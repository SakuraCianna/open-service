<script lang="ts" setup>
import { computed } from 'vue';
import { useRoute } from 'vue-router';
import { useHead } from '@vueuse/head';
import { useI18n } from 'vue-i18n';
import FavoriteButton from '@/components/FavoriteButton.vue';
import type { Tool } from '@/tools/tools.types';
const route = useRoute();
const { t } = useI18n();
const title = computed(() => t(`tools.${route.path.slice(1)}.title`, String(route.meta.name)));
useHead(computed(() => ({ title: `${title.value} · ${t('portal.title')}` })));
</script>
<template>
  <div class="tool-heading">
    <h1>{{ title }}</h1>
    <FavoriteButton :tool="{ name: route.meta.name, path: route.path } as Tool" />
  </div>
  <div class="tool-content">
    <Suspense><slot /></Suspense>
  </div>
</template>
