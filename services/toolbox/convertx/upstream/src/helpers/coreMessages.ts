import catalogue from '../../../../../../shared/i18n/messages.json';

// Save-to-Drive errors use the same messages as Core, without a second request.
export const coreMessages = Object.fromEntries(Object.entries(catalogue).filter(([code]) =>
  /^(?:request|auth|drive|storage|path|conversion)\./.test(code) || code === 'service.disabled'
));
