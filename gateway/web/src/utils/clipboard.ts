import { en, zh } from '../i18n/resources.ts';
export async function copyText(text: string): Promise<boolean> {
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {}

  const previousFocus = document.activeElement as HTMLElement | null;
  const input = document.createElement('textarea');
  input.value = text;
  input.setAttribute('readonly', '');
  input.style.position = 'fixed';
  input.style.opacity = '0';
  document.body.appendChild(input);
  input.select();
  let copied = false;
  try {
    copied = document.execCommand('copy');
  } catch {}
  input.remove();
  previousFocus?.focus();
  if (!copied) {
    const labels = document.documentElement?.lang === 'en' ? en : zh;
    try { window.prompt(labels.clipboard.text_58dd7448d4, text); } catch {}
  }
  return copied;
}
