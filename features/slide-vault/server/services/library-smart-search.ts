import 'server-only';
import { cachedReader, readAiConfig, readerFromConfig, type PlanReader } from '../ai/reader';
import { aiPicks, labelMenu, mergeLabels } from '../ai/label-menu';
import { readAsk, type AskOrder, type SearchPlan } from '../ai/search-plan';
import { openAiCompatibleDeckFactsReader, type DeckFactsReader } from '../ai/deck-facts';
import { cleanDeckTags, openAiCompatibleDeckTagsReader, slidesForTags, type DeckTagsReader, type UploadTagSuggestions } from '../ai/deck-tags';
import { extractSlides } from '../../../../workers/slide-vault/processors/extract-text';
import { openAiCompatibleStoryReader, type StoryReader } from '../ai/storyboard';
import { groupDuplicates, type SlideText } from '../duplicates';
import { hasMmoserConfig } from '../config';
import { loadLibraryIndex } from '../library-repository';
import { getSlideSummariesPg, listFilterValuesPg, listSlideTextsPg, smartSearchPg } from '../pg-repository';
import { tagsInQuery } from '../tags';
import { typedTags } from './tagged-first';
import { withDownloadCounts } from '../user-data';
import { fixtureSlideTexts, withDuplicateBadges } from './duplicate-badges';
import { fixtureFilterValues, fixtureRowsWhere, smartSearchFixtures, type SearchKnowledge } from './fixture-smart-search';
import { answersIntent, asksForAnything, intentScore, intentWhy, knownFromStory, looksRight, searchIntent } from './slide-intent';
import { loadSlideLooks, loadSlideReadings } from '../slide-knowledge';
import { mentionsWord, smartSearch, type SmartSearchResponse } from './smart-search';
import { buildStoryboard, clientSectors, keptOutOfStories, SECTOR_NAMES, type StoryboardResponse } from './storyboard';
import { deckFacts } from './search';
import { deckRequest } from '../ai/deck-request';
import { familiesOf } from './families';
import { askedSections, asksForCover, asksForSections, isSectionSearch, librarySections, sectionMembers, sectionWhy, sectionWordsIn, type SlideSection } from './sections';
import { findSlide } from '../library-repository';
import { toSummary } from './search';
import { refineStory } from './story-refine';
import type { StoryBeat, StoryRefineRequest, StoryRefineResult, StoryboardSlide } from '../../contracts/dto';
import { suggestDeckFacts, type DeckSuggestionResult } from './suggest-deck';
import { learnedForTopics } from '../story-feedback';
import { learnedScore, searchLearning, sinks, slideLikes, type SearchLearned } from '../search-feedback';
import { isInternalOnly, listDeckSlidesPg, listSlideLooksPg, slideLooksVersion, type DeckSlidesPg } from '../pg-repository';
import type { SlideSummary, StoryUserRole } from '../../contracts/dto';
import { FILE_CLUE_LOOKS } from '../../../../workers/slide-vault/processors/file-clues';

/**
 * Quick AI search over the whole library (docs/DECISIONS.md FD-16, FD-17): uploaded decks in
 * Postgres plus the sample decks, grouped like GET /search ("also in N decks").
 */

// One cached reader per configuration, so a repeated question doesn't call the model again.
let readerCache: { key: string; reader: PlanReader | null } | null = null;

/** The configured reader, cached. Throws when a provider is named but not fully set up. */
export function configuredReader(): PlanReader | null {
  const config = readAiConfig();
  const key = JSON.stringify(config);
  if (readerCache?.key !== key) {
    const reader = readerFromConfig(config);
    readerCache = { key, reader: reader && cachedReader(reader) };
  }
  return readerCache.reader;
}

/**
 * The "Deeper AI search" checkbox (FD-79): ai=off skips the AI reader for one search, so the rules
 * read it, as they do with no AI set up. Meaning search and everything else run as usual. Only the
 * person can turn the AI off; ai=on can never turn on a reader the server doesn't have.
 */
export const readerForSearch = (reader: PlanReader | null, ai: string | null): PlanReader | null => (ai === 'off' ? null : reader);

/**
 * Uploaded decks live in Postgres. A checkout without database settings searches the sample decks
 * only, quietly; a configured database that fails is logged, and search carries on without it.
 */
async function orWithoutDb<T>(what: string, run: () => Promise<T>, fallback: T): Promise<T> {
  if (!hasMmoserConfig()) return fallback;
  try {
    return await run();
  } catch (e) {
    console.error(`Postgres ${what} unavailable, using sample decks only`, e);
    return fallback;
  }
}

/**
 * The uploaded decks' slides in order, for deck sections and named words (FD-57, FD-56), read at
 * most once a minute. None without database settings, so a checkout without them is unchanged.
 */
const NO_UPLOADS: { sources: DeckSlidesPg[] } = { sources: [] };
let uploads: { at: number; library: { sources: DeckSlidesPg[] } } | null = null;
async function uploadedDecks(): Promise<{ sources: DeckSlidesPg[] }> {
  if (!hasMmoserConfig()) return NO_UPLOADS;
  if (uploads && Date.now() - uploads.at < 60_000) return uploads.library;
  const sources = await orWithoutDb('deck slides', listDeckSlidesPg, [] as DeckSlidesPg[]);
  uploads = { at: Date.now(), library: sources.length ? { sources } : NO_UPLOADS };
  return uploads.library;
}
const currentUploads = () => uploads?.library ?? NO_UPLOADS;

/**
 * A value read at most once a minute, and read again at once when `version()` has changed since (Alina's review of
 * PR #4, comment #9: new looks must be searchable when the upload finishes, not up to a minute later).
 */
export function readOnceAMinute<T>(load: () => Promise<T>, version: () => number, now: () => number = Date.now, ttlMs = 60_000): () => Promise<T> {
  let read: { at: number; version: number; value: T } | null = null;
  return async () => {
    const v = version();
    if (read && read.version === v && now() - read.at < ttlMs) return read.value;
    const value = await load();
    read = { at: now(), version: v, value };
    return value;
  };
}

/**
 * What uploaded slides look like, from the database (FD-99): read at most once a minute, and again as soon as this
 * server saves new looks (an upload, `slideLooksVersion`). Looks written by another process (`npm run looks:import`,
 * another server) are seen within the minute. None without database settings, and none (said once) where the looks
 * column isn't there yet, so search carries on by words.
 */
const NO_LOOKS = new Map<string, string[]>();
let looksColumnWarned = false;
const readUploadedLooks = readOnceAMinute(async () => {
  try {
    return await listSlideLooksPg();
  } catch (e) {
    if (!looksColumnWarned) console.warn('Slide looks could not be read from the database (run npm run db:setup, then npm run looks:import); look searches fall back to words.', e instanceof Error ? e.message : e);
    looksColumnWarned = true;
    return NO_LOOKS;
  }
}, slideLooksVersion);
async function uploadedLooks(): Promise<Map<string, string[]>> {
  if (!hasMmoserConfig()) return NO_LOOKS;
  return readUploadedLooks();
}

/**
 * Every look search knows: the data folder's files (keyed by the sample library's slide ids, FD-86) and the
 * database's looks column (keyed by uploaded slides' ids, FD-99). The two kinds of id never collide.
 */
async function knownLooks(): Promise<Map<string, string[]>> {
  const [files, db] = await Promise.all([loadSlideLooks(), uploadedLooks()]);
  return db.size ? new Map([...files, ...db]) : files;
}

/** Worked out once per sample-library load and uploaded-decks read. */
function onceFor<T>(cache: WeakMap<object, { uploads: object; value: T }>, key: object, make: () => T): T {
  const have = cache.get(key);
  if (have && have.uploads === currentUploads()) return have.value;
  const value = make();
  cache.set(key, { uploads: currentUploads(), value });
  return value;
}

/** Share of the library's slides whose title or text mentions a word, counted once per library load. */
const shares = new WeakMap<object, { uploads: object; value: Map<string, number> }>();
function wordShare(index: Awaited<ReturnType<typeof loadLibraryIndex>>, word: string): number {
  // Where each deck was made counts too: "Toronto" is named when the library has a Toronto deck,
  // even if no slide prints the word (31 Oct).
  const all: { slides: { title: string; text: string }[]; where: string | null }[] = [
    ...(index?.sources ?? []).map((s) => ({ slides: s.slides, where: deckFacts(s).location })),
    ...currentUploads().sources.map((d) => ({ slides: d.slides, where: d.location })),
  ];
  if (!all.length) return 1;
  const seen = onceFor(shares, index ?? NO_UPLOADS, () => new Map<string, number>());
  const cached = seen.get(word);
  if (cached !== undefined) return cached;
  const slides = all.flatMap((d) => d.slides.map((s) => `${s.title} ${s.text} ${d.where ?? ''}`));
  const share = slides.length ? slides.filter((s) => mentionsWord(s, word)).length / slides.length : 1;
  seen.set(word, share);
  return share;
}

/**
 * A light lean by how the person builds proposals (FD-59), in the words of each role (client/role-store):
 * a director's stories "lean on why M Moser, value"; a business developer's "lead with the client's
 * challenge and what we've learned"; BD support wants "one specific slide quickly" (survey), so no lean.
 * Small next to a named thing or a section, so it only reorders close calls.
 */
const LEAN: Partial<Record<StoryUserRole, { roles: string[]; types: string[] }>> = {
  director: { roles: ['why-us', 'outcome'], types: ['firm_profile', 'differentiator', 'fees_commercial'] },
  'business-developer': { roles: ['client-challenge', 'insight', 'experience'], types: ['case_study_detail', 'case_study_hero', 'client_understanding'] },
};
function roleLean(by: StoryUserRole | null, k: { role?: string; type?: string } | undefined): number {
  const lean = by ? LEAN[by] : undefined;
  if (!lean || !k) return 0;
  return (k.type && lean.types.includes(k.type)) || (k.role && lean.roles.includes(k.role)) ? 1.5 : 0;
}

/** Single words the library knows as names: clients, places, sectors, themes and projects. */
const names = new WeakMap<object, { uploads: object; value: Set<string> }>();
function knownNames(index: Awaited<ReturnType<typeof loadLibraryIndex>>, readings: Awaited<ReturnType<typeof loadSlideReadings>>): Set<string> {
  return onceFor(names, index ?? readings, () => {
    const out = new Set<string>();
    const add = (s?: string | null) => s?.toLowerCase().split(/[^a-z0-9]+/).forEach((w) => w.length >= 3 && out.add(w));
    for (const src of index?.sources ?? []) { const f = deckFacts(src); add(f.clientName); add(f.location); }
    // Uploaded decks name their client ("Unknown client" adds nothing new: both words are common).
    for (const deck of currentUploads().sources) {
      if (deck.client !== 'Unknown client') add(deck.client);
      add(deck.location);
    }
    for (const r of readings.values()) { r.sectors?.forEach(add); r.themes?.forEach(add); r.projects?.forEach(add); add(r.clientSector); }
    return out;
  });
}

/**
 * A database slide type counts for sections only when it uses the scan's names ("section_divider",
 * "team_resume"); any other wording would hide a divider, so it's left to the slide's own words.
 */
const scanTypes = new WeakMap<object, Set<string>>();
function typesFromScan(readings: Awaited<ReturnType<typeof loadSlideReadings>>): Set<string> {
  let have = scanTypes.get(readings);
  if (!have) scanTypes.set(readings, (have = new Set([...readings.values()].map((r) => r.type).filter((t): t is string => !!t))));
  return have;
}

/** Each slide's section, sample decks and uploaded decks (FD-57). */
const allSections = new WeakMap<object, { uploads: object; value: Map<string, SlideSection> }>();
function sectionsOf(index: Awaited<ReturnType<typeof loadLibraryIndex>>, readings: Awaited<ReturnType<typeof loadSlideReadings>>): Map<string, SlideSection> {
  return onceFor(allSections, index ?? readings, () => {
    const known = typesFromScan(readings);
    const dbType = new Map(currentUploads().sources.flatMap((d) => d.slides.map((s) => [s.id, s.type] as const)));
    const typeOf = (id: string) => readings.get(id)?.type ?? (known.has(dbType.get(id) ?? '') ? dbType.get(id)! : undefined);
    return new Map([...librarySections(index, typeOf), ...librarySections(currentUploads(), typeOf)]);
  });
}

/**
 * "Every map", "all our offices" (FD-87): a request for all of something isn't cut to the first screenful.
 * Still capped, at the most one search may return.
 */
export const ALL_LIMIT = 100;
export const limitFor = (query: string, limit: number): number => (readAsk(query).all ? Math.max(limit, ALL_LIMIT) : limit);

/**
 * Results in the order the request asked for (FD-87): newest or oldest by the deck's year, most or least
 * liked by Useful clicks, most used by downloads. Ties keep the search's own order, so the best match
 * still leads among equals; slides with no year or no clicks go after those that have them.
 */
export function inAskedOrder<T extends { slide: SlideSummary }>(items: T[], order: AskOrder | null, likes: Map<string, number>): T[] {
  if (!order) return items;
  const key = (s: SlideSummary): number | null => {
    if (order === 'newest' || order === 'oldest') return s.provenance.deckYear ?? null;
    if (order === 'most-used') return s.downloads ?? 0;
    return likes.get(s.id) ?? null;
  };
  const up = order === 'oldest' || order === 'least-liked';
  return items
    .map((item, i) => ({ item, i, k: key(item.slide) }))
    .sort((a, b) => (a.k === null ? (b.k === null ? a.i - b.i : 1) : b.k === null ? -1 : (up ? a.k - b.k : b.k - a.k) || a.i - b.i))
    .map((x) => x.item);
}

/**
 * Slides known to look other than the request asks ("maps": a slide the sorter saw as a table), for results that
 * come from outside the search, such as meaning search's top-up (FD-86). Nothing is ruled out when no look is asked.
 */
export async function looksWrongFor(query: string): Promise<(id: string) => boolean> {
  const intent = searchIntent(query);
  if (!intent.looks.length) return () => false;
  const [readings, looks] = await Promise.all([loadSlideReadings(), knownLooks()]);
  return (id) => looksRight(intent, { looks: readings.get(id)?.looks?.length ? readings.get(id)!.looks : looks.get(id) }) === false;
}

/**
 * The results of a search that asks for a look ("maps"), when some are known to look that way: those lead; a slide
 * nothing has looked at yet stays behind them only when its own words matched; and a request for all of them
 * ("every map") keeps such a slide only from a deck nobody has scanned (FD-86, FD-87, FD-99). Untouched when no
 * result is known to match, so words still answer a library nobody has looked at.
 */
export function keptForLook<T extends { slide: { id: string }; matched: string[] }>(items: T[], opts: { looksRight: (id: string) => boolean | null; all: boolean; inUnscannedDeck: (id: string) => boolean }): T[] {
  const right = items.filter((i) => opts.looksRight(i.slide.id) === true);
  if (!right.length) return items;
  const rest = items.filter((i) => opts.looksRight(i.slide.id) !== true && i.matched.length > 0 && (!opts.all || opts.inUnscannedDeck(i.slide.id)));
  return [...right, ...rest];
}

/** inAskedOrder for a request's own words, reading the likes only when they're needed. */
export async function askedOrder<T extends { slide: SlideSummary }>(query: string, items: T[]): Promise<T[]> {
  const { order } = readAsk(query);
  if (!order) return items;
  return inAskedOrder(items, order, order === 'most-liked' || order === 'least-liked' ? await slideLikes() : new Map());
}

export async function searchLibrary(query: string, limit: number, opts: { reader: PlanReader | null; read: boolean; force?: boolean; by?: StoryUserRole | null; includeHidden?: boolean; readQuery?: string; alsoWords?: string[]; noSections?: boolean }): Promise<SmartSearchResponse> {
  const index = await loadLibraryIndex();
  // What colleagues marked useful or not relevant for searches with these words (FD-59).
  // The words as typed decide sections, order and what colleagues learned. `readQuery` is the same words minus the ones whose
  // chip the person crossed out (search-ignore.ts): it decides the kind of slide, topics, year and client.
  const readQuery = opts.readQuery ?? query;
  const learned = await searchLearning(query, opts.by ?? null);
  // What the search asks for beyond its words (FD-33): a kind of slide, a sector, a theme, matched
  // against the reviewed metadata and the local model's reading of each slide.
  const readings = await loadSlideReadings();
  const looks = await knownLooks();
  // What search knows of a slide: its reading, plus the picture sorter's or the file's look when the describing model hasn't read it.
  const known = (id: string) => { const k = readings.get(id); const l = looks.get(id); return l && !k?.looks?.length ? { ...(k ?? { role: '', topics: [], about: '' }), looks: l } : k; };
  const intent = searchIntent(readQuery);
  // The database is asked for looks only once its looks column is filled (FD-99); until then its search is by words as before.
  const dbHasLooks = (await uploadedLooks()).size > 0;
  // The deck sections a search asks for (FD-57, "page breakers"): "resumes" finds each deck's résumé
  // section, "banner slides in case studies" each case-study section's cover.
  await uploadedDecks();
  const sections = sectionsOf(index, readings);
  // The person switched the section reading off (crossed it out, or ticked other sections): the words ask for none.
  const sectionQuery = opts.noSections ? '' : query;
  const asked = askedSections(sectionQuery);
  const cover = asksForCover(sectionQuery);
  const inAsked = (id: string) => { const sec = sections.get(id); return !!sec && sec.kinds.some((k) => asked.includes(k)); };
  const sectionScore = (id: string) => {
    if (!inAsked(id)) return 0;
    const sec = sections.get(id)!;
    // The cover leads when one is asked for; otherwise the section's first pages ("the Priya page and the four after it").
    return 5 + (sec.divider ? (cover ? 12 : 1) : cover ? 0 : Math.max(0, 3 - sec.position) * 0.5);
  };
  const notRelevant = (id: string) => sinks(learned.get(id));
  // What the search asks for in labels: the rules' own reading, plus what the AI adds when it reads the search (FD-83).
  // The AI's picks arrive with the plan, so this is set when the search runs; the rules alone until then.
  let wanted = intent;
  const knownFor = (it: typeof intent): SearchKnowledge => ({
    about: (id) => { const k = readings.get(id); return k ? `${k.about} ${k.topics.join(' ')}` : ''; },
    boost: (id) => intentScore(it, known(id)) + sectionScore(id) + learnedScore(learned.get(id)) + roleLean(opts.by ?? null, readings.get(id)),
    answers: (id) => (asksForAnything(it) && answersIntent(it, known(id))) || inAsked(id),
    // Hidden-in-source and internal-only slides are left out before the limit (FD-50, FD-53): a deck
    // that opens with hidden notes (Ferrous MSA) otherwise fills "ferrous msa" with slides the app then drops.
    // A look asked for gates (FD-86): "maps" leaves out a slide the vision model saw as something else ("PROJECT ROAD MAP"),
    // and keeps a slide it hasn't read yet. Office words then only order the maps.
    skip: (s) => (!opts.includeHidden && (s.hiddenInSource || isInternalOnly(s))) || looksRight(it, known(s.id)) === false,
  });
  const result = await smartSearch(
    readQuery,
    limit,
    {
      context: async () => {
        const db = await orWithoutDb('filter values', listFilterValuesPg, { clients: [], categories: [] });
        const fx = fixtureFilterValues(index);
        return {
          clients: [...new Set([...db.clients, ...fx.clients])].sort(),
          categories: [...new Set([...db.categories, ...fx.categories])].sort(),
          labels: labelMenu(SECTOR_NAMES),
        };
      },
      reader: opts.reader,
      // The real decks are searched with what's known about each slide too: kind, sector, theme (FD-70).
      search: async (plan, max) => {
        wanted = mergeLabels(intent, plan.labels);
        return [...byLearning(await orWithoutDb('search', () => smartSearchPg(plan, max, { ...wanted, looks: dbHasLooks ? wanted.looks : [], ai: aiPicks(plan.labels) }), []), learned), ...smartSearchFixtures(index, plan, max, knownFor(wanted))].slice(0, max);
      },
      howCommon: (word) => wordShare(index, word),
      isKnownName: (word) => knownNames(index, readings).has(word),
      alsoMeans: (word) => clientSectors(word),
      madeIn: (s) => s.provenance.location ?? null,
      rankLast: (s) => (readings.get(s.id)?.type === 'team_resume' && !wanted.types.includes('team_resume')) || notRelevant(s.id),
      // A slide "mentions" Toronto when its deck was made there, and QNBC when the model read it on the slide.
      alsoSays: (s) => { const k = readings.get(s.id); return [k?.about, k?.topics.join(' '), k?.sectors?.join(' '), k?.clientSector, k?.themes?.join(' '), k?.projects?.join(' '), s.provenance.sourceTitle, s.provenance.sourceFileName, s.provenance.location, s.provenance.clientName].filter(Boolean).join(' '); },
      log: (m) => console.warn(m),
    },
    { read: opts.read, force: opts.force, alsoWords: opts.alsoWords },
  );

  // A search for a section shows each deck's section once before the rest (Alina, 28 Oct: "search
  // between different decks for that particular bunch of slides"), led by its first page (Gabby: "the
  // Priya page… those 1, 2, 3, 4 next pages"), or by its cover when a cover is asked for.
  // A search that also asks for a kind of slide ("resumes", "case study") is led by its best slide of that kind.
  if (isSectionSearch(sectionQuery)) {
    const lead = new Map<string, (typeof result.items)[number]>();
    // Only a narrow kind narrows the lead ("resumes": a résumé, not the team section's org chart). Every page
    // of a firm section is about the firm, so "firm overview" leads with each section's first page, reviewed or not.
    const byKind = intent.types.some((t) => t !== 'firm_profile' && t !== 'differentiator') && !cover;
    for (const item of result.items) {
      const sec = sections.get(item.slide.id);
      if (!sec || !sec.kinds.some((k) => asked.includes(k))) continue;
      // Only a slide of that kind leads ("resumes": a résumé, not the section's org chart).
      if (byKind && !intent.types.includes(readings.get(item.slide.id)?.type ?? '')) continue;
      const have = lead.get(sec.dividerId);
      const rank = (id: string) => { const x = sections.get(id)!; return cover ? (x.divider ? 0 : 1 + x.position) : x.divider ? 1000 : x.position; };
      if (!have || (!byKind && rank(item.slide.id) < rank(have.slide.id))) lead.set(sec.dividerId, item);
    }
    const first = new Set([...lead.values()].map((i) => i.slide.id));
    // Sections named in the search's own words go first ("firm overview": a deck's "Firm profile" before its
    // "About M Moser"), people type what the divider says. Otherwise the search's order stands.
    const said = query.toLowerCase().split(/[^a-z0-9]+/).filter((w) => w.length >= 3);
    const named = (id: string) => { const n = sections.get(id)!.name.toLowerCase(); return said.filter((w) => n.includes(w)).length; };
    const order = result.items.filter((i) => first.has(i.slide.id)).map((i, n) => ({ i, n, hits: named(i.slide.id) })).sort((a, b) => b.hits - a.hits || a.n - b.n).map((x) => x.i);
    result.items = [...order, ...result.items.filter((i) => !first.has(i.slide.id))];
  }

  // "Every map" (FD-87): all the slides known to look that way, not the slides nothing has looked at yet. Those
  // still fill in when no slide is known to match, and below a request that didn't ask for all.
  // Any look asked for, with slides known to match: a slide nothing has looked at yet stays only when its own words
  // matched ("maps" asked of the screen's 100 results was 24 maps and 68 slides that only shared a deck with one).
  // While only some decks have been looked at (FD-99), "all" still shows a slide from a deck nobody has scanned when its
  // words matched, after the known ones: a real map there is not hidden. Once every deck is scanned there are none.
  if (intent.looks.length) {
    const deckOf = new Map<string, string>();
    const scanned = new Set<string>();
    for (const src of [...(index?.sources ?? []), ...currentUploads().sources]) {
      for (const sl of src.slides) {
        deckOf.set(sl.id, src.id);
        // Scanned means its pictures were read: looks from the file alone (saved at upload, FD-100) don't count.
        if (known(sl.id)?.looks?.some((l) => !FILE_CLUE_LOOKS.has(l))) scanned.add(src.id);
      }
    }
    result.items = keptForLook(result.items, {
      looksRight: (id) => looksRight(intent, known(id)),
      all: readAsk(query).all,
      inUnscannedDeck: (id) => { const d = deckOf.get(id); return !!d && !scanned.has(d); },
    });
  }

  // Marked not relevant for searches like this more often than useful: shown last (Alina: "I didn't want to see… a director's interview").
  if (learned.size) result.items = [...result.items.filter((i) => !notRelevant(i.slide.id)), ...result.items.filter((i) => notRelevant(i.slide.id))];

  const texts: SlideText[] = [...fixtureSlideTexts(index), ...(await orWithoutDb('slide text', listSlideTextsPg, [] as SlideText[]))];
  const slideDeck = new Map(texts.map((t) => [t.id, t.sourceId]));
  const badged = withDuplicateBadges(result.items.map((i) => i.slide), duplicatesOf(texts), slideDeck);
  // Real "Most downloaded" counts (FD-18); left off when there's no database.
  const counted = await withDownloadCounts(badged, (e) => console.error('Download counts unavailable', e));
  const byId = new Map(result.items.map((i) => [i.slide.id, i]));
  // Say what each slide is in the search's terms, ahead of the words it matched.
  const said = (id: string, why: string) => {
    // What the local files know (sample decks), else what the database knows (real decks, FD-70).
    // The look comes from the files or the database's looks column (FD-99), so a map that never says "map" says why it is here.
    const base = readings.get(id) ?? knownFromStory(byId.get(id)!.slide);
    const look = looks.get(id);
    const kind = intentWhy(wanted, look && !base?.looks?.length ? { ...(base ?? {}), looks: look } : base);
    const where = sectionWhy(sections.get(id), asked, cover);
    return [where, kind, why].filter(Boolean).join(' ').trim();
  };
  const sectionOf = (id: string) => { const sec = sections.get(id); return sec ? { name: sec.name, kind: sec.kind, divider: sec.divider, dividerId: sec.dividerId } : null; };
  // The order asked for ("most recent", "most liked", "most used"), after downloads are counted (FD-87).
  const ordered = (await askedOrder(query, counted.map((slide) => ({ slide })))).map((x) => x.slide);
  // The star on "Why it fits" only when the AI's stored reading of the slide shaped the sentence, not when it is a plain word match.
  const aiRead = (id: string) => { const r = readings.get(id); return !!r && !!intentWhy(wanted, r); };
  return { ...result, sections: asksForSections(query) ? askedSections(query) : undefined, sectionWords: sectionWordsIn(query), items: ordered.map((slide) => { const item = byId.get(slide.id)!; return { ...item, slide: { ...slide, section: sectionOf(slide.id) }, why: said(slide.id, item.why), aiRead: aiRead(slide.id) }; }) };
}

/**
 * Near-identical slides across the library, worked out once per set of slides (FD-94): grouping takes about 0.2 s
 * for the whole library and only changes when a deck is added or taken away or a slide renamed, not on every search.
 */
let duplicateCache: { key: string; groups: ReturnType<typeof groupDuplicates> } | null = null;
function duplicatesOf(texts: SlideText[]): ReturnType<typeof groupDuplicates> {
  const key = `${texts.length}:${texts.map((t) => `${t.id}=${t.title}`).join('|')}`;
  if (duplicateCache?.key !== key) duplicateCache = { key, groups: groupDuplicates(texts) };
  return duplicateCache.groups;
}

/** Slide summaries by id for sample-deck and uploaded-deck slides alike (the database's are read in one go). */
async function summariesFor(index: Awaited<ReturnType<typeof loadLibraryIndex>>, ids: string[]): Promise<Map<string, SlideSummary>> {
  const out = new Map<string, SlideSummary>();
  if (index) for (const id of ids) { const found = findSlide(index, id); if (found) out.set(id, toSummary(found.source, found.slide)); }
  const rest = ids.filter((id) => !out.has(id));
  for (const s of rest.length ? await orWithoutDb('section slides', () => getSlideSummariesPg(rest), []) : []) out.set(s.id, s);
  return out;
}

const sectionTag = (sec: SlideSection) => ({ name: sec.name, kind: sec.kind, divider: sec.divider, dividerId: sec.dividerId });
const visibleSlide = (s: SlideSummary, includeHidden: boolean) => includeHidden || (!s.hiddenInSource && !isInternalOnly(s));

/**
 * One deck section in full, in deck order (FD-57, FD-80): every slide from its divider to the next, not
 * only the ones a search matched, so a section can be opened in the preview and added to a draft deck
 * whole. Hidden-in-source and internal-only slides are left out unless asked for, as in search.
 */
export async function sectionSlides(dividerId: string, includeHidden = false): Promise<{ name: string; kind: string; slides: SlideSummary[] } | null> {
  const index = await loadLibraryIndex();
  await uploadedDecks();
  const sections = sectionsOf(index, await loadSlideReadings());
  const members = sectionMembers(sections, dividerId);
  if (!members.length) return null;
  const found = await summariesFor(index, members.map(([id]) => id));
  const slides: SlideSummary[] = [];
  for (const [id, sec] of members) {
    const slide = found.get(id);
    if (slide && visibleSlide(slide, includeHidden)) slides.push({ ...slide, section: sectionTag(sec) });
  }
  return slides.length ? { name: members[0][1].name, kind: members[0][1].kind, slides } : null;
}

/**
 * Every deck's section of one standard kind, for browsing sections without a search (FD-80): the cover
 * (the divider, else the section's first slide), the name and how many slides it has. A section of two
 * kinds ("Firm background / relevant experience") is listed under both. At most MAX_SECTIONS.
 */
const MAX_SECTIONS = 120;
export async function sectionList(kind: string, includeHidden = false): Promise<{ dividerId: string; name: string; kind: string; slideCount: number; cover: SlideSummary }[]> {
  const index = await loadLibraryIndex();
  await uploadedDecks();
  const sections = sectionsOf(index, await loadSlideReadings());
  const byDivider = new Map<string, { sec: SlideSection; coverId: string; at: number; n: number }>();
  for (const [id, sec] of sections) {
    if (!(sec.kinds as string[]).includes(kind)) continue;
    const have = byDivider.get(sec.dividerId);
    if (!have) byDivider.set(sec.dividerId, { sec, coverId: id, at: sec.position, n: 1 });
    else { have.n += 1; if (sec.position < have.at) { have.at = sec.position; have.coverId = id; have.sec = sec; } }
  }
  const picked = [...byDivider.values()].slice(0, MAX_SECTIONS);
  const found = await summariesFor(index, picked.map((p) => p.coverId));
  const out: { dividerId: string; name: string; kind: string; slideCount: number; cover: SlideSummary }[] = [];
  for (const p of picked) {
    const cover = found.get(p.coverId);
    if (cover && visibleSlide(cover, includeHidden)) out.push({ dividerId: p.sec.dividerId, name: p.sec.name, kind: p.sec.kind, slideCount: p.n, cover: { ...cover, section: sectionTag(p.sec) } });
  }
  return out;
}

/** The configured storyboard reader, or null for the standard story order. Throws when misconfigured. */
export function configuredStoryReader(env: Record<string, string | undefined> = process.env): StoryReader | null {
  const config = readAiConfig(env);
  if (config.provider === 'none') return null;
  // Building a whole story is a bigger job than reading a search, and people expect it to take a
  // moment, so it gets its own, longer limit (SV_AI_STORY_TIMEOUT_MS, default 90 seconds).
  const storyMs = Number(env.SV_AI_STORY_TIMEOUT_MS || 90000);
  if (!Number.isInteger(storyMs) || storyMs < 1000 || storyMs > 300000) throw new Error('SV_AI_STORY_TIMEOUT_MS must be a whole number from 1000 to 300000.');
  return openAiCompatibleStoryReader({ ...config, timeoutMs: Math.max(config.timeoutMs, storyMs) });
}

/**
 * The real decks in the database, re-ranked by what colleagues marked for searches like this one
 * (FD-59, FD-78): marked useful first, sent last by at least two Not relevant clicks (sinks), the
 * database's order kept otherwise; one Not relevant click doesn't move a database result (2 Nov).
 * The sample decks get the same through their boost; without this, the database's results never
 * learned, which is where M Moser's library lives.
 */
/** The learned score a database result needs before it is moved ahead of unrated results. */
export const LIFT = 1;

export function byLearning<T extends { summary: { id: string } }>(rows: T[], learned: Map<string, SearchLearned>): T[] {
  if (!learned.size) return rows;
  /* Last if sunk; ahead of the rest if clearly more useful than not, the more the further ahead; one stray Not relevant keeps its place (the database's order is already a good guess).
     "Clearly" is a score of at least LIFT: one Useful in a mostly-same search (2) lifts a slide, but one in a search that only
     shares some words (under 1) doesn't jump it ahead of every unrated result (3 Nov review: the Nov 2 spreading, coming back
     through partial matches). */
  const place = (l: SearchLearned | undefined) => (sinks(l) ? -1 : learnedScore(l) >= LIFT ? learnedScore(l) : 0);
  return rows.map((r, i) => ({ r, i, s: place(learned.get(r.summary.id)) })).sort((a, b) => b.s - a.s || a.i - b.i).map((x) => x.r);
}

/** What search learned (FD-59) for the brief's topics, counted as for a search of those words. */
const storySearchLearning = (topics: string[], role: StoryUserRole | null) => searchLearning(topics.join(' '), role, 'any');

const NO_TAGS = { of: () => undefined, rows: [] };

/**
 * People's own tags (FD-58) named in a brief, as search uses them: "a story for Priya's hospital
 * pitch" finds the slides someone tagged Priya. Off without a database, like search.
 */
async function storyTags(index: Awaited<ReturnType<typeof loadLibraryIndex>>, brief: string) {
  const hits = typedTags(brief, await orWithoutDb('tags', () => tagsInQuery(brief), []));
  if (!hits.length) return NO_TAGS;
  const onSlide = new Map(hits.filter((h) => h.on === 'slide').map((h) => [h.id, h.tag]));
  const onDeck = new Map(hits.filter((h) => h.on === 'deck').map((h) => [h.id, h.tag]));
  const local = fixtureRowsWhere(index, (id) => onSlide.has(id), onSlide.size);
  const missing = [...onSlide.keys()].filter((id) => !local.some((r) => r.summary.id === id));
  const fromDb = missing.length ? await orWithoutDb('tagged slides', () => getSlideSummariesPg(missing), []) : [];
  const rows = [
    ...local,
    // Uploaded slides: their title is what's known here; what the scan read on them comes through knowledge.
    ...fromDb.map((summary) => ({ summary, facts: { title: summary.title, text: '', client: null, year: null, category: null, bestOfTheBest: false } })),
  ].filter((r) => !keptOutOfStories(r.summary));
  return { of: (slideId: string, deckId: string) => onSlide.get(slideId) ?? onDeck.get(deckId), rows };
}

/** A client situation turned into a story of slides from the whole library (FD-22). */
export async function storyboardLibrary(situation: string, opts: { reader: StoryReader | null; read: boolean; answers?: string; role?: StoryUserRole | null; mode?: 'retrieve' | 'reimagine' | 'build' }): Promise<StoryboardResponse> {
  const index = await loadLibraryIndex();
  // An existing deck asked for by name (FD-31): open it as saved, or retell it with all its slides.
  const decks = (index?.sources ?? []).map((src) => {
    const f = deckFacts(src);
    return { id: src.id, title: f.title, fileName: src.fileName, clientName: f.clientName, year: f.deckYear, category: f.category, location: f.location, versionId: src.versionId, slideCount: src.slides.length };
  });
  const asked = deckRequest(situation, decks, opts.mode);
  if (asked.mode === 'missing') {
    const what = asked.name ? `No ${asked.name} deck` : `No decks from ${asked.years.join(' or ')}`;
    return { reader: 'rules', readerNote: null, summary: '', questions: [], sections: [], topics: [], role: opts.role ?? null, title: `${what} in the library`, thesis: '', close: '', beats: [], composer: 'rules', considered: 0, mode: 'retrieve', missing: { name: asked.name, years: asked.years } };
  }
  const named = asked.mode === 'build' ? null : { id: asked.deck.id, title: asked.deck.title, slideCount: asked.deck.slideCount };
  if (asked.mode === 'retrieve' && named) {
    return { reader: 'rules', readerNote: null, summary: '', questions: [], sections: [], topics: [], role: opts.role ?? null, title: named.title, thesis: '', close: '', beats: [], composer: 'rules', considered: 0, mode: 'retrieve', deck: named };
  }
  const sourceIds = new Set(asked.mode === 'reimagine' ? (index?.sources.find((x) => x.id === asked.deck.id)?.slides.map((x) => x.id) ?? []) : []);
  const source = named && sourceIds.size ? { deck: named, rows: fixtureRowsWhere(index, (id) => sourceIds.has(id), sourceIds.size) } : undefined;
  // Slides that belong together (FD-42), for a story one family clearly answers.
  const familyOf = familiesOf(index);
  const families = {
    of: (id: string) => familyOf.get(id),
    rows: async (f: { slideIds: string[] }) => {
      const at = new Map(f.slideIds.map((id, i) => [id, i]));
      return fixtureRowsWhere(index, (id) => at.has(id), f.slideIds.length).sort((a, b) => at.get(a.summary.id)! - at.get(b.summary.id)!);
    },
  };
  // A new story about clients we already have decks for: those decks are context for it.
  const theirIds = new Set(asked.mode === 'build' ? asked.context.flatMap((d) => index?.sources.find((x) => x.id === d.id)?.slides.map((x) => x.id) ?? []) : []);
  const context = asked.mode === 'build' && theirIds.size ? { decks: asked.context.map((d) => ({ id: d.id, title: d.title })), rows: fixtureRowsWhere(index, (id) => theirIds.has(id), theirIds.size) } : undefined;
  // What the local model read on each slide (FD-26), when the scan has been run on this library.
  const readings = await loadSlideReadings();
  const looks = await knownLooks();
  // What search knows of a slide, looks included (FD-86), so a brief reads slides the way search does.
  const known = (id: string) => { const k = readings.get(id); const l = looks.get(id); return l && !k?.looks?.length ? { ...(k ?? { role: '', topics: [], about: '' }), looks: l } : k; };
  // What the brief asks for beyond its words, read as search reads a request (FD-33, FD-87): the kind of slide,
  // the client's sector, themes and looks ("a hospitality client", "show our office map"). It only reorders
  // what each part's search found; the story's parts still decide what goes where.
  const wanted = searchIntent(situation);
  // A page that frames a deck (cover, thank-you, divider, contents) proves nothing about a sector: never lifted.
  const FRAMING = new Set(['cover', 'closing', 'section_divider', 'table_of_contents', 'cover_letter', 'blank_or_placeholder', 'legal_admin', 'rfp_worksheet']);
  const storyBoost = (id: string) => (FRAMING.has(readings.get(id)?.type ?? '') ? 0 : intentScore(wanted, known(id)));
  // The brief's words are searched in what was read on each slide too, as home search does (FD-33):
  // a slide that says "builders" can answer a brief about the people who built an app.
  const readText: SearchKnowledge | undefined = readings.size || looks.size
    ? { about: (id) => { const k = readings.get(id); return k ? `${k.about} ${k.topics.join(' ')}` : ''; }, boost: storyBoost, answers: () => false }
    : undefined;
  // A new story is told with slides that say something; a cover or a thank-you page from another deck never is (a retold
  // deck keeps its own, through `source`, not this search).
  const saysSomething = (id: string) => !FRAMING.has(readings.get(id)?.type ?? '') || readings.get(id)?.type === 'section_divider';
  const search = async (plan: SearchPlan, max: number) =>
    [...(await orWithoutDb('search', () => smartSearchPg(plan, max), [])), ...smartSearchFixtures(index, plan, max, readText)].filter((r) => saysSomething(r.summary.id)).slice(0, max);
  const knowledge = readings.size
    ? { of: (id: string) => readings.get(id), forPart: async (role: string, limit: number, first?: (id: string) => boolean) => {
          const inPart = (id: string) => readings.get(id)?.role === role && saysSomething(id);
          const lead = first ? fixtureRowsWhere(index, (id) => inPart(id) && first(id), limit) : [];
          return [...lead, ...fixtureRowsWhere(index, (id) => inPart(id) && !lead.some((r) => r.summary.id === id), limit - lead.length)];
        } }
    : undefined;
  // Retelling a deck: what the deck is ("RFP, HQ relocation/renovation") tells the rest of the
  // library what a missing part should be about, when the request is only "the story of Barlow's".
  // The page breakers search found (FD-57) split a retold deck where the deck itself does.
  await uploadedDecks();
  const sections = sectionsOf(index, readings);
  const isDivider = (id: string) => sections.get(id)?.dividerId === id;
  const sectionOf = (id: string) => { const x = sections.get(id); return x && { key: x.dividerId, name: x.name, kind: /\bappendix\b/i.test(x.name) ? 'appendix' : x.kind }; };
  const brief = source ? `${situation}\n${source.deck.title.replace(/ · /g, ', ')}` : situation;
  const result = await buildStoryboard(brief, { reader: opts.reader, search, learned: learnedForTopics, searchLearned: storySearchLearning, tagged: (text) => storyTags(index, text), isDivider, sectionOf, knowledge, source, context, families, log: (m) => console.warn(m) }, { read: opts.read, answers: opts.answers, role: opts.role ?? null });
  const all = [...result.sections.flatMap((s) => s.items.map((i) => i.slide)), ...result.beats.flatMap((b) => [b.lead, ...b.more].map((i) => i.slide))];
  const counted = new Map((await withDownloadCounts(all, (e) => console.error('Download counts unavailable', e))).map((s) => [s.id, s]));
  const withCounts = <T extends { slide: SlideSummary }>(i: T): T => ({ ...i, slide: counted.get(i.slide.id) ?? i.slide });
  return {
    ...result,
    sections: result.sections.map((s) => ({ ...s, items: s.items.map(withCounts) })),
    beats: result.beats.map((b) => ({ ...b, lead: withCounts(b.lead), more: b.more.map(withCounts) })),
  };
}

/** The configured deck-facts reader (FD-23), or null when no AI provider is set up. */
export function configuredDeckFactsReader(env: Record<string, string | undefined> = process.env): DeckFactsReader | null {
  const config = readAiConfig(env);
  return config.provider === 'none' ? null : openAiCompatibleDeckFactsReader(config);
}

/** The AI that suggests tags for an upload (FD-85); null when no AI is set up. A bad setting throws, as for the other readers. */
export function configuredDeckTagsReader(env: Record<string, string | undefined> = process.env): DeckTagsReader | null {
  const config = readAiConfig(env);
  return config.provider === 'none' ? null : openAiCompatibleDeckTagsReader(config);
}

/**
 * Deck and slide tags the AI reads from a file about to be uploaded (FD-85). Null when it can't: the person still
 * has the details and the tags suggested from similar slides. Nothing is stored.
 */
export async function suggestUploadTags(fileName: string, bytes: Uint8Array, opts: { reader: DeckTagsReader | null; clientName?: string | null }): Promise<UploadTagSuggestions | null> {
  if (!opts.reader) return null;
  try {
    const slides = slidesForTags(await extractSlides(bytes));
    if (!slides.length) return null;
    const menu = labelMenu(SECTOR_NAMES);
    const answer = await opts.reader.read({ fileName, slides, themes: menu.themes, sectors: menu.sectors });
    return cleanDeckTags(answer, { slides, themes: menu.themes, sectors: menu.sectors, clientName: opts.clientName });
  } catch (e) {
    console.warn(`Deck tags reader ${opts.reader.name} unavailable, no AI tags: ${(e as Error).message}`);
    return null;
  }
}

/** Suggested deck facts for a file about to be uploaded, checked against the library's categories (FD-23). */
export async function suggestUploadFacts(fileName: string, bytes: Uint8Array, opts: { reader: DeckFactsReader | null; read: boolean; folderPath: string | null }): Promise<DeckSuggestionResult> {
  const db = await orWithoutDb('filter values', listFilterValuesPg, { clients: [], categories: [] });
  const categories = [...new Set([...db.categories, ...fixtureFilterValues(await loadLibraryIndex()).categories])].sort();
  return suggestDeckFacts(fileName, bytes, { reader: opts.reader, categories, log: (m) => console.warn(m) }, { folderPath: opts.folderPath, read: opts.read });
}

/**
 * One message in a conversation about the story on screen (FD-43). The story continues: Useful slides
 * stay, things asked for are found and added where they belong, things asked away are taken out. A
 * message that asks for none of that is more context: the story is rebuilt with it, Useful slides kept.
 */
export async function refineStoryboard(req: StoryRefineRequest, opts: { reader: StoryReader | null; read: boolean }): Promise<StoryRefineResult> {
  const index = await loadLibraryIndex();
  const readings = await loadSlideReadings();
  const familyOf = familiesOf(index);
  const known = (id: string) => readings.get(id);
  const neverShow = (id: string) => { const k = readings.get(id); return k?.reuse === 'internal - never show' || !!k?.flags?.some((f) => /names another client|leftover/i.test(f)); };
  // Only the ids come from the browser: every slide is read again from the library, sample decks and uploaded decks
  // alike, the same two places the story was built from (Alina's review of PR #4, comment #18: reading only the sample
  // decks here dropped uploaded slides, Useful ones included, before the edit was applied).
  const ids = [...new Set(req.beats.flatMap((b) => b.slideIds))];
  const slides = await summariesFor(index, ids);
  const asSlide = (id: string, why: string): StoryboardSlide | null => { const s = slides.get(id); return s ? { slide: s, why: why.slice(0, 600), matched: [], reasons: { brief: [], part: [], from: [] } } : null; };
  const beats: StoryBeat[] = req.beats
    .map((b): StoryBeat | null => {
      const items = b.slideIds.map((id) => asSlide(id, b.why)).filter((x): x is StoryboardSlide => !!x);
      if (!items.length) return null;
      const cut = (t: string, n: number) => String(t ?? '').slice(0, n);
      return { role: b.role, ...(b.kind ? { kind: b.kind } : {}), title: cut(b.title, 140), bridge: cut(b.bridge, 400), narration: cut(b.narration, 900), why: cut(b.why, 500), matches: (b.matches ?? []).slice(0, 2).map((m) => cut(m, 40)), lead: items[0], more: items.slice(1) };
    })
    .filter((b): b is StoryBeat => !!b);
  const pinned = new Set(req.pinned.filter((id) => ids.includes(id)));
  const tellable = (i: StoryboardSlide) => !keptOutOfStories(i.slide) && !neverShow(i.slide.id);
  const toSlide = (r: { summary: SlideSummary }, why: string): StoryboardSlide => ({ slide: r.summary, why, matched: [], reasons: { brief: [], part: [], from: [] } });

  const result = await refineStory(beats, req.message, pinned, {
    find: async (phrase, limit) => (await searchLibrary(phrase, limit, { reader: null, read: false })).items.map((i) => ({ slide: i.slide, why: i.why, matched: i.matched, reasons: { brief: [], part: [], from: [] } })),
    known: (id) => { const k = known(id); return k && { role: k.role, about: k.about, type: k.type }; },
    familyMates: async (id) => {
      const f = familyOf.get(id);
      if (!f) return [];
      const at = new Map(f.slideIds.map((x, i) => [x, i]));
      return fixtureRowsWhere(index, (x) => at.has(x) && x !== id, f.slideIds.length).sort((a, b) => at.get(a.summary.id)! - at.get(b.summary.id)!).map((r) => toSlide(r, `From the same set: ${f.title}.`));
    },
    tellable,
  });
  if (result.understood) return { reply: result.reply, beats: result.beats };

  // Not a request to change the story: more context about the client. Rebuild with it, keep the Useful slides.
  const story = await storyboardLibrary(req.situation, { reader: opts.reader, read: opts.read, answers: req.message, role: req.role ?? null, mode: 'build' });
  const have = new Set(story.beats.flatMap((b) => [b.lead, ...b.more].map((i) => i.slide.id)));
  const back = [...pinned].filter((id) => !have.has(id)).map((id) => asSlide(id, 'You marked this useful.')).filter((x): x is StoryboardSlide => !!x);
  for (const item of back) {
    const role = (known(item.slide.id)?.role ?? 'why-us') as StoryBeat['role'];
    const home = [...story.beats].reverse().find((b) => b.role === role) ?? story.beats[story.beats.length - 1];
    if (home) home.more.push(item);
  }
  const kept = pinned.size ? ` Kept the ${pinned.size} slide${pinned.size === 1 ? '' : 's'} you marked useful.` : '';
  return { reply: `Rebuilt the story with that in mind.${kept}`, story };
}
