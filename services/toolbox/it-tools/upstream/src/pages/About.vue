<script setup lang="ts">
import { appBaseUrl } from '@/utils/base-url';
</script>
<template>
  <article class="tool-about">
    <h1>IT-Tools</h1>
    <p>{{ $t('portal.credits') }}</p>
    <p>
      <a href="https://github.com/sharevb/it-tools" target="_blank" rel="noopener noreferrer">{{ $t('portal.source') }}</a> ·
      <a href="https://github.com/CorentinTh/it-tools" target="_blank" rel="noopener noreferrer">{{ $t('portal.original') }}</a> ·
      <a :href="`${appBaseUrl}LICENSE.txt`" target="_blank" rel="noopener">{{ $t('portal.license') }}</a>
    </p>
  </article>
</template>
