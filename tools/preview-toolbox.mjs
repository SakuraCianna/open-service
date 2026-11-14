import { runToolboxBrowser } from '../gateway/web/tests/toolbox-browser.test.mjs';

const result = await runToolboxBrowser();
console.log(JSON.stringify(result, null, 2));
