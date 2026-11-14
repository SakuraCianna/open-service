<script setup lang="ts">
import { useI18n } from 'vue-i18n';
import * as jose from 'jose';
import JSON5 from 'json5';
import hexArray from 'hex-array';
import { Base64 } from 'js-base64';
import { decodeJwt, getJwtAlgorithm } from './jwt-parser.service';
import { useValidation } from '@/composable/validation';
import { isNotThrowing } from '@/utils/boolean';
import { withDefaultOnError } from '@/utils/defaults';

const { t } = useI18n();

const rawJwt = ref(
  'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIiwibmFtZSI6IkpvaG4gRG9lIiwiaWF0IjoxNTE2MjM5MDIyfQ.SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c',
);

const decodedJWT = computed(() =>
  withDefaultOnError(() => decodeJwt({ jwt: rawJwt.value }), { header: [], payload: [] }),
);

const sections = [
  { key: 'header', title: 'portal.header' },
  { key: 'payload', title: 'portal.payload' },
] as const;

const validation = useValidation({
  source: rawJwt,
  rules: [
    {
      validator: (value) => value.length > 0 && isNotThrowing(() => decodeJwt({ jwt: rawJwt.value })),
      message: () => t('tools.jwt-parser.texts.message-invalid-jwt'),
    },
  ],
});

const secretOrPublicKey = ref('');
const secretEncoding = ref<'text' | 'base64' | 'hex' | 'key' | 'jwk'>('text');
const encodings = computed(() => [
  { label: t('tools.jwt-parser.texts.label-jwk'), value: 'jwk' },
  { label: t('tools.jwt-parser.texts.label-pub-key'), value: 'key' },
  { label: t('tools.jwt-parser.texts.label-secret-raw-text'), value: 'text' },
  { label: t('tools.jwt-parser.texts.label-secret-hex-array'), value: 'hex' },
  { label: t('tools.jwt-parser.texts.label-secret-base64'), value: 'base64' },
]);
const signatureVerification = ref<{ status: 'empty' | 'pending' | 'valid' | 'invalid'; error: string }>({
  status: 'empty',
  error: '',
});
watch(
  [rawJwt, secretOrPublicKey, secretEncoding],
  async (_values, _previous, onCleanup) => {
    let current = true;
    onCleanup(() => {
      current = false;
    });
    const keyValue = secretOrPublicKey.value;
    const jwt = rawJwt.value.trim();
    if (!keyValue || !jwt) {
      signatureVerification.value = { status: 'empty', error: '' };
      return;
    }
    signatureVerification.value = { status: 'pending', error: '' };
    try {
      const alg = getJwtAlgorithm({ jwt });
      if (alg !== 'HS256' && alg !== 'RS256') {
        throw new Error(t('portal.unsupportedAlgorithm'));
      }
      let key: jose.KeyLike | Uint8Array;
      if (secretEncoding.value === 'jwk' || keyValue.trimStart().startsWith('{')) {
        const jwk = JSON5.parse(keyValue);
        if ((alg === 'HS256' && jwk.kty !== 'oct') || (alg === 'RS256' && jwk.kty !== 'RSA')) {
          throw new Error(t('portal.keyMismatch'));
        }
        if (jwk.d) {
          throw new Error(t('portal.publicKeyRequired'));
        }
        key = await jose.importJWK(jwk, alg);
      } else if (secretEncoding.value === 'key' || keyValue.includes('-----BEGIN')) {
        if (alg !== 'RS256') {
          throw new Error(t('portal.keyMismatch'));
        }
        key = await jose.importSPKI(keyValue.trim(), alg);
      } else {
        if (alg !== 'HS256') {
          throw new Error(t('portal.rsaKeyRequired'));
        }
        if (secretEncoding.value === 'hex') {
          if (!/^(?:[a-fA-F0-9]{2})+$/.test(keyValue)) {
            throw new Error(t('portal.invalidHex'));
          }
          key = hexArray.fromString(keyValue);
        } else if (secretEncoding.value === 'base64') {
          if (!Base64.isValid(keyValue)) {
            throw new Error(t('portal.invalidBase64'));
          }
          key = Base64.toUint8Array(keyValue);
        } else {
          key = new TextEncoder().encode(keyValue);
        }
      }
      await jose.jwtVerify(jwt, key, { algorithms: [alg] });
      if (current) {
        signatureVerification.value = { status: 'valid', error: '' };
      }
    } catch {
      if (current) {
        signatureVerification.value = { status: 'invalid', error: 'portal.invalidSignature' };
      }
    }
  },
  { immediate: true, flush: 'sync' },
);
</script>

<template>
  <c-card>
    <c-input-text
      v-model:value="rawJwt"
      test-id="jwt-token"
      :label="t('tools.jwt-parser.texts.label-jwt-to-decode')"
      :validation="validation"
      :placeholder="t('tools.jwt-parser.texts.placeholder-put-your-token-here')"
      rows="5"
      multiline
      raw-text
      autofocus
      mb-3
    />

    <n-table v-if="validation.isValid">
      <tbody>
        <template v-for="section of sections" :key="section.key">
          <th colspan="2" class="table-header">
            {{ t(section.title) }}
          </th>
          <tr v-for="{ claim, claimDescription, friendlyValue, value } in decodedJWT[section.key]" :key="claim + value">
            <td class="claims">
              <span font-bold>
                {{ claim }}
              </span>
              <span v-if="claimDescription" ml-2 op-70> ({{ claimDescription }}) </span>
            </td>
            <td>
              <span>{{ value }}</span>
              <span v-if="friendlyValue" ml-2 op-70> ({{ friendlyValue }}) </span>
            </td>
          </tr>
        </template>
      </tbody>
    </n-table>

    <c-card :title="t('tools.jwt-parser.texts.title-signature-validation')">
      <c-select
        v-model:value="secretEncoding"
        label-placement="left"
        :label="t('tools.jwt-parser.texts.label-secret-encoding')"
        :options="encodings"
        mb-2
      />
      <c-input-text
        v-model:value="secretOrPublicKey"
        test-id="jwt-verification-key"
        autocomplete="off"
        :label="t('tools.jwt-parser.texts.label-secret-or-public-key-spki-or-jwk')"
        :placeholder="t('tools.jwt-parser.texts.placeholder-put-your-secret-or-public-key-here')"
        rows="5"
        multiline
        raw-text
        autofocus
        mb-3
      />

      <c-alert v-if="signatureVerification.status === 'invalid'" data-test-id="jwt-invalid">
        {{ t(signatureVerification.error) }}
      </c-alert>

      <n-alert v-if="signatureVerification.status === 'valid'" type="success" data-test-id="jwt-valid">
        {{ t('tools.jwt-parser.texts.tag-signature-verified') }}
      </n-alert>
    </c-card>
  </c-card>
</template>

<style lang="less" scoped>
.table-header {
  text-align: center;
}
</style>
