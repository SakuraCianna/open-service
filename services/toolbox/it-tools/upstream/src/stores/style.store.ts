import { defineStore } from 'pinia';
import { computed } from 'vue';
import { useMediaQuery } from '@vueuse/core';
import { useITStorage } from '@/composable/queryParams';
export const useStyleStore = defineStore('style', () => ({
  themeMode: 'light',
  isDarkTheme: computed(() => false),
  toggleDark: () => {},
  isMenuCollapsed: useITStorage('isMenuCollapsed', true),
  isSmallScreen: useMediaQuery('(max-width: 700px)'),
}));
