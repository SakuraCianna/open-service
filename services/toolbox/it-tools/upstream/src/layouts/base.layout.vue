<script lang="ts" setup>
import { computed, ref, watch } from 'vue';
import { RouterLink, useRoute, useRouter } from 'vue-router';
import IconArrowLeft from '~icons/tabler/arrow-left';
import { useToolStore } from '@/tools/tools.store';
import FavoriteButton from '@/components/FavoriteButton.vue';
import { runtimeConfig, loadRuntimeConfig } from '@/portal/runtime-config';
import { updateRequired, failedRoute } from '@/portal/update-state';
import { appBaseUrl } from '@/utils/base-url';
import { useI18n } from 'vue-i18n';
import { selectPortalLocale } from '@/portal/locale';

const { t, locale } = useI18n();
const standalone = window.self === window.top;

const route = useRoute();
const router = useRouter();
const store = useToolStore();
const search = ref('');
const category = ref('');
const favoritesOnly = ref(false);
const showCatalog = computed(() => route.name === 'home' || search.value || category.value || favoritesOnly.value);
const groups = computed(() =>
  store.toolsByCategory
    .map((group) => ({
      ...group,
      components: group.components.filter((tool) => {
        const query = search.value.trim().toLocaleLowerCase();
        return (
          (!category.value || category.value === group.id) &&
          (!favoritesOnly.value || store.isToolFavorite({ tool })) &&
          (!query || [tool.name, tool.path, ...tool.keywords].join(' ').toLocaleLowerCase().includes(query))
        );
      }),
    }))
    .filter((group) => group.components.length),
);
function resetCatalog() {
  search.value = '';
  category.value = '';
  favoritesOnly.value = false;
}
watch(() => route.path, resetCatalog);
async function retryTool() {
  updateRequired.value = false;
  if (failedRoute.value) {
    const path = failedRoute.value;
    failedRoute.value = '';
    try {
      await router.push(path);
    } catch {
      updateRequired.value = true;
    }
  }
}
function refreshApp() {
  window.location.assign(`${appBaseUrl}${route.path.replace(/^\//, '')}`);
}
</script>

<template>
  <div class="portal-tools">
    <nav class="tool-picker" :aria-label="t('portal.title')">
      <RouterLink to="/" class="catalog-link" :data-test-id="route.meta.isTool ? 'back-to-tools' : 'catalog-home'"
        :aria-label="t(route.meta.isTool ? 'portal.backToTools' : 'portal.allTools')" @click="resetCatalog">
        <IconArrowLeft v-if="route.meta.isTool" aria-hidden="true" />
        <span>{{ t(route.meta.isTool ? 'portal.backToTools' : 'portal.title') }}</span>
      </RouterLink>
      <input v-model="search" type="search" :placeholder="t('portal.search')" :aria-label="t('portal.search')" autocomplete="off" />
      <select v-model="category" :aria-label="t('portal.category')">
        <option value="">{{ t('portal.allCategories') }}</option>
        <option v-for="group in store.toolsByCategory" :key="group.id" :value="group.id">{{ group.name }}</option>
      </select>
      <button type="button" :aria-pressed="favoritesOnly" @click="favoritesOnly = !favoritesOnly">{{ t('portal.favorites') }}</button>
      <button v-if="standalone" type="button" :aria-label="t('portal.language')" @click="selectPortalLocale(locale === 'en' ? 'zh-CN' : 'en')">{{ locale === 'en' ? '中文' : 'EN' }}</button>
    </nav>
    <div v-if="runtimeConfig.failures.length" class="load-notice" role="status">
      <span>{{ t('portal.configFallback') }}</span>
      <button type="button" :disabled="runtimeConfig.retrying" @click="loadRuntimeConfig(true)">
        {{ t(runtimeConfig.retrying ? 'portal.retrying' : 'portal.retryConfig') }}
      </button>
    </div>
    <div v-if="updateRequired" class="load-notice" role="alert">
      <span>{{ t('portal.loadFailed') }}</span>
      <button type="button" @click="retryTool">{{ t('portal.retryTool') }}</button>
      <button type="button" @click="refreshApp">{{ t('portal.refresh') }}</button>
    </div>
    <div v-if="showCatalog" class="tool-catalog" :aria-label="t('portal.catalog')">
      <section v-for="group in groups" :key="group.id">
        <h2>{{ group.name }}</h2>
        <div class="tool-grid">
          <div v-for="tool in group.components" :key="tool.path" class="tool-tile">
            <RouterLink :to="tool.path">{{ tool.name }}</RouterLink>
            <FavoriteButton :tool="tool" />
          </div>
        </div>
      </section>
      <p v-if="!groups.length" class="empty-state">{{ t('portal.empty') }}</p>
    </div>
    <main class="page-content"><slot /></main>
  </div>
</template>
