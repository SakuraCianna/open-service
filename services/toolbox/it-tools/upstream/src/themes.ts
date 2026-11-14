import type { GlobalThemeOverrides } from 'naive-ui';

export const lightThemeOverrides: GlobalThemeOverrides = {
  common: {
    // Keep <body> the same color as the Layout background: Safari 26+ ignores
    // theme-color and derives its browser chrome tint from the body background.
    bodyColor: '#f8fafd',
    primaryColor: '#0b57d0',
    primaryColorHover: '#1769e0',
    primaryColorPressed: '#0842a0',
    primaryColorSuppl: '#0b57d0',
    fontFamily: "'Google Sans', 'Noto Sans SC', sans-serif",
    fontFamilyMono: "'Google Sans Code', 'Noto Sans SC', monospace",
  },

  Menu: {
    itemHeight: '32px',
  },

  Layout: { color: '#f8fafd' },

  AutoComplete: {
    peers: {
      InternalSelectMenu: { height: '500px' },
    },
  },
};

export const darkThemeOverrides: GlobalThemeOverrides = {
  common: {
    primaryColor: '#1ea54cFF',
    primaryColorHover: '#36AD6AFF',
    primaryColorPressed: '#0C7A43FF',
    primaryColorSuppl: '#36AD6AFF',
    // Match the Layout background (see lightThemeOverrides.common.bodyColor)
    bodyColor: '#1c1c1c',
  },

  Notification: {
    color: '#333333',
  },

  AutoComplete: {
    peers: {
      InternalSelectMenu: { height: '500px', color: '#1e1e1e' },
    },
  },

  Menu: {
    itemHeight: '32px',
  },

  Layout: {
    color: '#1c1c1c',
    siderColor: '#232323',
    siderBorderColor: 'transparent',
  },

  Card: {
    color: '#232323',
    borderColor: '#282828',
  },

  Table: {
    tdColor: '#232323',
    thColor: '#353535',
  },
};
