import type { CopyReport, LocalizedViewResult, ViewDescriptor } from '@agentix-e/novadb-specs';
import { isPlainObject } from './support/primitives.ts';
import { NovaError } from './errors.ts';

/** BCP-47-shaped language tag accepted for locale requests and catalogue keys. */
export const LOCALE_TAG_PATTERN = /^[A-Za-z]{2,3}(?:-[A-Za-z0-9]{2,8})*$/;

const KEY_SCOPE_PATTERN = /^(?:\*|[a-z][a-z0-9]*(?:\.[a-z][a-z0-9-]*)+|[A-Za-z0-9][A-Za-z0-9_.:-]{0,127})$/;
const KEY_SLOT_PATTERN = /^(?:view\.(?:title|subtitle)|action\.[A-Za-z][A-Za-z0-9_.-]{0,63}\.(?:label|description))$/;
const RTL_LANGUAGES: readonly string[] = ['ar', 'he', 'fa', 'ur'];

/** Copy catalogue configuration consumed by localization. */
export interface CopyConfig {
  readonly availableLocales: readonly string[];
  readonly defaultLocale: string;
  readonly fallbackLocale: string | null;
  readonly catalogs: Readonly<Record<string, Readonly<Record<string, string>>>>;
}

/** Formatting options for `formatValue`; locale must be explicit. */
export interface ValueFormatOptions {
  readonly locale?: string;
  readonly style?: 'decimal' | 'currency' | 'percent';
  readonly currency?: string;
}

/** Whether a string is a structurally valid locale tag. */
export function isLocaleTag(value: string): boolean {
  return LOCALE_TAG_PATTERN.test(value);
}

/** Whether a catalogue key follows `<scope>|<slot>`; malformed keys fail closed. */
export function isCopyKey(value: string): boolean {
  const separator = value.indexOf('|');
  if (separator <= 0) return false;
  const scope = value.slice(0, separator);
  const slot = value.slice(separator + 1);
  if (slot.includes('|')) return false;
  return KEY_SCOPE_PATTERN.test(scope) && KEY_SLOT_PATTERN.test(slot);
}

function badCatalog(detail: string): NovaError {
  return new NovaError('E_COPY_BAD_CATALOG', detail);
}

/** Validate and defensively copy a locale-to-entries catalogue mapping. */
export function validateCopyCatalogs(
  catalogs: unknown,
): Readonly<Record<string, Readonly<Record<string, string>>>> {
  if (!isPlainObject(catalogs)) throw badCatalog('catalogs must be an object keyed by locale tag');
  const out: Record<string, Readonly<Record<string, string>>> = {};
  for (const [locale, entries] of Object.entries(catalogs)) {
    if (!isLocaleTag(locale)) throw badCatalog(`catalogue locale ${locale} is not a valid tag`);
    if (!isPlainObject(entries)) throw badCatalog(`catalogue ${locale} must be an object of keys to strings`);
    const copy: Record<string, string> = {};
    for (const [key, value] of Object.entries(entries)) {
      if (!isCopyKey(key)) throw badCatalog(`catalogue key ${key} is malformed`);
      if (typeof value !== 'string' || value.length === 0) {
        throw badCatalog(`translation for ${key} must be a non-empty string`);
      }
      copy[key] = value;
    }
    out[locale] = Object.freeze(copy);
  }
  return Object.freeze(out);
}

function directionFor(locale: string): 'ltr' | 'rtl' {
  const language = locale.split('-')[0]!.toLowerCase();
  return RTL_LANGUAGES.includes(language) ? 'rtl' : 'ltr';
}

/**
 * Resolve a requested locale against the deployment list: exact tag, same
 * language, configured fallback, or a named refusal. The result always names
 * the catalogue locale that will be consulted.
 */
export function resolveLocale(
  requested: string | undefined,
  config: CopyConfig,
): { readonly locale: string; readonly dir: 'ltr' | 'rtl'; readonly matched: 'exact' | 'language' | 'fallback' } {
  const tag = requested ?? config.defaultLocale;
  if (!isLocaleTag(tag)) {
    throw new NovaError('E_COPY_BAD_LOCALE', `locale ${tag} is not a valid language tag`, { locale: tag });
  }
  const lower = tag.toLowerCase();
  const exact = config.availableLocales.find((locale) => locale.toLowerCase() === lower);
  if (exact !== undefined) {
    return { locale: exact, dir: directionFor(exact), matched: 'exact' };
  }
  const language = tag.split('-')[0]!.toLowerCase();
  const byLanguage = config.availableLocales.find(
    (locale) => locale.split('-')[0]!.toLowerCase() === language,
  );
  if (byLanguage !== undefined) {
    return { locale: byLanguage, dir: directionFor(byLanguage), matched: 'language' };
  }
  if (config.fallbackLocale !== null) {
    return { locale: config.fallbackLocale, dir: directionFor(config.fallbackLocale), matched: 'fallback' };
  }
  throw new NovaError('E_LOCALE_UNAVAILABLE', `locale ${tag} is not served by this deployment`, {
    locale: tag,
    available: [...config.availableLocales],
  });
}

function lookup(
  entries: Readonly<Record<string, string>>,
  view: ViewDescriptor,
  slot: string,
): string | undefined {
  for (const scope of [view.viewId, view.kind, '*']) {
    const value = entries[`${scope}|${slot}`];
    if (value !== undefined) return value;
  }
  return undefined;
}

/**
 * Localize the copy slots derived from a descriptor (`view.title` and action
 * labels/descriptions). The payload and ACL are untouched, so every language
 * shares one payload digest; missing entries are counted, never hidden.
 */
export function localizeView(
  view: ViewDescriptor,
  requestedLocale: string | undefined,
  config: CopyConfig,
): LocalizedViewResult {
  const resolved = resolveLocale(requestedLocale, config);
  const entries = config.catalogs[resolved.locale] ?? {};
  const applied: string[] = [];
  const untranslated: string[] = [];
  let title = view.title;
  if (title !== undefined) {
    const translated = lookup(entries, view, 'view.title');
    if (translated === undefined) untranslated.push('view.title');
    else {
      title = translated;
      applied.push('view.title');
    }
  }
  let actions = view.actions;
  if (actions !== undefined) {
    actions = actions.map((action) => {
      const labelSlot = `action.${action.id}.label`;
      const labelTranslation = lookup(entries, view, labelSlot);
      if (labelTranslation === undefined) untranslated.push(labelSlot);
      else applied.push(labelSlot);
      let description = action.description;
      if (description !== undefined) {
        const descriptionSlot = `action.${action.id}.description`;
        const descriptionTranslation = lookup(entries, view, descriptionSlot);
        if (descriptionTranslation === undefined) untranslated.push(descriptionSlot);
        else {
          description = descriptionTranslation;
          applied.push(descriptionSlot);
        }
      }
      return {
        ...action,
        ...(labelTranslation === undefined ? {} : { label: labelTranslation }),
        ...(description === undefined ? {} : { description }),
      };
    });
  }
  const localized: ViewDescriptor = {
    ...view,
    ...(title === undefined ? {} : { title }),
    ...(actions === undefined ? {} : { actions }),
  };
  const copy: CopyReport = {
    locale: resolved.locale,
    dir: resolved.dir,
    matched: resolved.matched,
    applied,
    untranslated,
  };
  return { view: localized, copy };
}

/**
 * Format a number with an explicit locale so identical inputs always produce
 * identical text regardless of host defaults.
 */
export function formatValue(value: number, options: ValueFormatOptions = {}): string {
  if (options.locale === undefined) {
    throw new NovaError('E_COPY_LOCALE_REQUIRED', 'formatValue requires an explicit locale');
  }
  if (!isLocaleTag(options.locale)) {
    throw new NovaError('E_COPY_BAD_LOCALE', `locale ${options.locale} is not a valid language tag`, {
      locale: options.locale,
    });
  }
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new NovaError('E_COPY_BAD_LOCALE', 'formatValue requires a finite number', { value });
  }
  const style = options.style ?? 'decimal';
  if (style !== 'decimal' && style !== 'currency' && style !== 'percent') {
    throw new NovaError('E_COPY_BAD_LOCALE', `format style ${String(style)} is not supported`, { style });
  }
  let currency: string | undefined;
  if (style === 'currency') {
    if (typeof options.currency !== 'string' || !/^[A-Z]{3}$/.test(options.currency)) {
      throw new NovaError('E_COPY_BAD_LOCALE', 'currency style requires a three-letter currency code', {
        currency: options.currency,
      });
    }
    currency = options.currency;
  } else if (options.currency !== undefined) {
    throw new NovaError('E_COPY_BAD_LOCALE', 'currency is only accepted with currency style', {
      currency: options.currency,
    });
  }
  return new Intl.NumberFormat(options.locale, {
    style,
    ...(currency === undefined ? {} : { currency }),
  }).format(value);
}
