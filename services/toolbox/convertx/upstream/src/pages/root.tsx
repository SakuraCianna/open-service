import { Elysia } from "elysia";
import { BaseHtml } from "../components/base";
import { Header } from "../components/header";
import { getAllTargets } from "../converters/main";
import { ACCOUNT_REGISTRATION, ALLOW_UNAUTHENTICATED, BRANDING, HIDE_HISTORY, WEBROOT } from "../helpers/env";
import { newJob } from "../services/jobs";
import { userService } from "./user";
import { requestLocale, translator } from '../helpers/i18n';
import { Text } from '../components/text';

export const root = new Elysia().use(userService).get("/", async ({ user, request }) => {
  const locale = requestLocale(request), t = translator(locale);
  const job = await newJob(user);
    return (
      <BaseHtml webroot={WEBROOT} locale={locale}>
        <>
          <Header
            locale={locale}
            webroot={WEBROOT}
            branding={BRANDING}
            accountRegistration={ACCOUNT_REGISTRATION}
            allowUnauthenticated={ALLOW_UNAUTHENTICATED}
            hideHistory={HIDE_HISTORY}
            loggedIn
          />
          <main
            class={`
              w-full flex-1 px-2
              sm:px-4
            `}
          >
            <article class="article">
              <div class="mb-4 scrollbar-thin max-h-[50vh] overflow-y-auto">
                <table
                  id="file-list"
                  class={`
                    w-full table-auto rounded-sm bg-neutral-900
                    [&_td]:p-4
                    [&_td]:first:max-w-[30vw] [&_td]:first:truncate
                    [&_tr]:rounded-sm [&_tr]:border-b [&_tr]:border-neutral-800
                  `}
                />
              </div>
              <div
                id="dropzone"
                class={`
                  relative flex h-48 w-full items-center justify-center rounded-sm border
                  border-dashed border-neutral-700 transition-all
                  hover:border-neutral-600
                  [&.dragover]:border-4 [&.dragover]:border-neutral-500
                `}
              >
                <span>
                  <b><Text k="choose" locale={locale} /></b><Text k="drop" locale={locale} />
                </span>
                <input
                  type="file"
                  data-i18n-aria-label="choose"
                  aria-label={t('choose')}
                  name="file"
                  multiple
                  class="absolute inset-0 size-full cursor-pointer opacity-0"
                />
              </div>
            </article>
            <form
              method="post"
              action={`${WEBROOT}/convert`}
              class="relative mx-auto mb-4 w-full max-w-4xl"
            >
              <input type="hidden" name="file_names" id="file_names" /><input type="hidden" name="job_id" id="job_id" value={String(job.id)} />
              <article class="article w-full">
                <input
                  type="search"
                  name="convert_to_search"
                  data-i18n-placeholder="search"
                  placeholder={t('search')}
                  autocomplete="off"
                  class="w-full rounded-sm bg-neutral-800 p-4"
                />
                <div class="select_container relative">
                  <article
                    class={`
                      convert_to_popup absolute z-2 m-0 hidden h-[30vh] max-h-[50vh] w-full flex-col
                      overflow-x-hidden overflow-y-auto rounded-sm bg-neutral-800
                      sm:h-[30vh]
                    `}
                  >
                    {Object.entries(getAllTargets()).map(([converter, targets]) => (
                      <article
                        class={`
                          convert_to_group flex w-full flex-col border-b border-neutral-700 p-4
                        `}
                        data-converter={converter}
                      >
                        <header class="mb-2 w-full text-xl font-bold" safe>
                          {converter}
                        </header>
                        <ul class={`convert_to_target flex flex-row flex-wrap gap-1`}>
                          {targets.map((target) => (
                            <button
                              // https://stackoverflow.com/questions/121499/when-a-blur-event-occurs-how-can-i-find-out-which-element-focus-went-to#comment82388679_33325953
                              tabindex={0}
                              class={`
                                target rounded-sm bg-neutral-700 p-1 text-base
                                hover:bg-neutral-600
                              `}
                              data-value={`${target},${converter}`}
                              data-target={target}
                              data-converter={converter}
                              type="button"
                              safe
                            >
                              {target}
                            </button>
                          ))}
                        </ul>
                      </article>
                    ))}
                  </article>

                  {/* Hidden element which determines the format to convert the file too and the converter to use */}
                  <select name="convert_to" data-i18n-aria-label="target" aria-label={t('target')} required hidden>
                    <option selected disabled value="" data-i18n="target">
                      {t('target')}
                    </option>
                    {Object.entries(getAllTargets()).map(([converter, targets]) => (
                      <optgroup label={converter}>
                        {targets.map((target) => (
                          <option value={`${target},${converter}`} safe>
                            {target}
                          </option>
                        ))}
                      </optgroup>
                    ))}
                  </select>
                </div>
              </article>
              <div class="conversion-options" hidden>
                <label><Text k="compression" locale={locale} /><select name="preset"><option value="small" data-i18n="small">{t('small')}</option><option value="balanced" selected data-i18n="balanced">{t('balanced')}</option><option value="quality" data-i18n="quality">{t('quality')}</option></select></label>
                <label><Text k="resolution" locale={locale} /><select name="resolution"><option value="original" data-i18n="original">{t('original')}</option><option value="1080">1080p</option><option value="720">720p</option><option value="480">480p</option></select></label>
                <label data-image-quality="true"><Text k="imageQuality" locale={locale} /><input type="number" name="quality" value="85" min="1" max="100" /></label>
              </div>
              <input
                class={`
                  w-full btn-primary opacity-100
                  disabled:cursor-not-allowed disabled:opacity-50
                `}
                type="submit"
                data-i18n-value="start"
                value={t('start')}
                disabled
              />
            </form>
          </main>
          <script type="module" src={`${WEBROOT}/script.js`} />
        </>
      </BaseHtml>
    );

}, { auth: true });
