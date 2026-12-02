import {
  DEFAULT_LIMIT,
  fail,
  fixtureSlideTexts,
  cachedDuplicateGroups,
  listSlideTextsPg,
  loadLibraryIndex,
  ok,
  RATE_POLICIES,
  rateLimit,
  searchSlides,
  searchSlidesPg,
  type SlideText,
  withDuplicateBadges,
} from '@/features/slide-vault/server';
import { withPacks } from '@/features/slide-vault/server/packs';
import { isInternalOnly } from '@/features/slide-vault/server/pg-repository';
import { withTags } from '@/features/slide-vault/server/tags';
import type { ArchivedFilter } from '@/features/slide-vault/server/pg-repository';
import { withDownloadCounts } from '@/features/slide-vault/server/user-data';

// GET /search?q=&kind=slide&cursor=&limit= (docs/DATA_AND_API.md)
//
// Queries both the synthetic-fixture JSON index and the Postgres tables uploads write to,
// and concatenates the results. The two aren't merged into one cursor-paginated system yet
// (noted as a follow-up, not a silent gap) -- today's goal is an uploaded deck's slides
// actually showing up here, not full cross-source pagination correctness.
export async function GET(request: Request) {
  const limited = await rateLimit(request, RATE_POLICIES.search);
  if (limited) return limited;
  const url = new URL(request.url);
  const kind = url.searchParams.get('kind') ?? 'slide';
  if (kind !== 'slide') return fail(400, 'BAD_REQUEST', 'Only kind=slide is available.');
  const limit = Number(url.searchParams.get('limit') ?? DEFAULT_LIMIT);
  if (!Number.isInteger(limit)) return fail(400, 'BAD_REQUEST', 'limit must be a whole number.');
  const query = url.searchParams.get('q') ?? '';
  // Archived decks are left out unless asked for: archived=include adds them (marked
  // provenance.archived), archived=only lists just them, for the Archived decks page (FD-50, FD-52).
  const archivedParam = url.searchParams.get('archived');
  const archived: ArchivedFilter = archivedParam === 'include' ? 'include' : archivedParam === 'only' ? 'only' : 'exclude';
  // tag=: only slides with that free-form tag, on the slide or its deck (FD-53). Sample decks have no tags.
  const tag = url.searchParams.get('tag')?.trim() || null;

  const index = await loadLibraryIndex();
  // Sample decks are never archived, so "only archived" leaves them out.
  const fixtureResult = index && archived !== 'only' && !tag ? searchSlides(index, { query, cursor: url.searchParams.get('cursor'), limit }) : { items: [], nextCursor: null };

  let uploadedItems: Awaited<ReturnType<typeof searchSlidesPg>> = [];
  try {
    // Uploaded decks come only with the first page: the sample decks' cursor pages, these don't.
    uploadedItems = url.searchParams.get('cursor') ? [] : await searchSlidesPg(query, limit, archived, tag);
  } catch (e) {
    // Supabase not configured on this checkout yet, or a transient error: fall back to
    // fixture-only results rather than failing the whole search.
    console.error('Postgres search unavailable, showing fixture results only', e);
  }

  if (!index && uploadedItems.length === 0 && archived !== 'only' && !tag) {
    return fail(503, 'LIBRARY_NOT_READY', 'The library is empty. Run `npm run ingest` or upload a deck.', true);
  }

  // Duplicate grouping (PRD P1): one card per group, marked "also in N decks". Groups are worked out
  // once per set of slide texts and reused until a slide changes, so paging through the library
  // doesn't regroup the whole corpus on every request (Alina's review #15).
  let texts: SlideText[] = fixtureSlideTexts(index);
  try {
    texts = [...texts, ...(await listSlideTextsPg())];
  } catch (e) {
    console.error('Postgres slide text unavailable, grouping fixture slides only', e);
  }
  const groups = cachedDuplicateGroups(texts);
  const slideDeck = new Map(texts.map((t) => [t.id, t.sourceId]));
  // duplicates=all keeps every copy so a deck's page can list all its slides; the badge is still added.
  const collapse = url.searchParams.get('duplicates') !== 'all';
  // Slides hidden in the original deck are usually internal notes or checklists, so they're left out
  // unless the request asks for them with hidden=include (Grant, 21 Oct; docs/DECISIONS.md FD-50).
  const includeHidden = url.searchParams.get('hidden') === 'include';
  // The same goes for slides the team marked "internal - never show" (FD-53).
  const visible = [...uploadedItems, ...fixtureResult.items].filter((s) => includeHidden || (!s.hiddenInSource && !isInternalOnly(s)));
  const items = withDuplicateBadges(visible, groups, slideDeck, collapse);

  // Real "Most downloaded" counts (FD-18). Without the database, slides simply have no count.
  const counted = await withDownloadCounts(items, (e) => console.error('Download counts unavailable', e));
  // Each slide in a pack carries the whole pack, in order (FD-38, FD-52).
  // Each slide in a pack carries the whole pack, in order (FD-38, FD-52), and its free tags (FD-53).
  return ok(await withTags(await withPacks(counted)), { page: { nextCursor: fixtureResult.nextCursor } });
}
