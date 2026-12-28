import test from "node:test";
import assert from "node:assert/strict";
import { classifyCollectionNode, findUnassignedSavedPosts, getCollectionsStrict, paginateSavedStrict } from "../src/igapi.js";
import { savedExportName } from "../src/names.js";
import { createZip } from "../src/zip.js";

function makeRawPost({ code, pk, mediaType = 1, productType = "feed", takenAt = 1780000000, savedCollectionIds = undefined }) {
  const node = {
    code,
    pk,
    id: `${pk}_999`,
    media_type: mediaType,
    product_type: productType,
    taken_at: takenAt,
    caption: { text: `Caption ${code}` },
    user: { username: `user_${code}` },
    image_versions2: { candidates: [{ url: `https://cdn/${code}.jpg`, width: 1080, height: 1080 }] },
  };
  if (mediaType === 2) {
    node.video_versions = [{ url: `https://cdn/${code}.mp4`, width: 720, height: 1280 }];
  }
  if (mediaType === 8) {
    node.carousel_media = [
      { media_type: 1, image_versions2: { candidates: [{ url: `https://cdn/${code}_1.jpg`, width: 1080, height: 1080 }] } },
      { media_type: 2, video_versions: [{ url: `https://cdn/${code}_2.mp4`, width: 720, height: 1280 }], image_versions2: { candidates: [{ url: `https://cdn/${code}_2.jpg`, width: 720, height: 1280 }] } },
    ];
  }
  if (savedCollectionIds !== undefined) {
    node.saved_collection_ids = savedCollectionIds;
  }
  return node;
}

test("1. Accurately identifies unassigned Reels, Posts, and Carousels across multi-page collections & saved feed", async () => {
  const pUnassignedReel = makeRawPost({ code: "R_NONE", pk: 101, mediaType: 2, productType: "clips", takenAt: 1780000500 });
  const pUnassignedCarousel = makeRawPost({ code: "C_NONE", pk: 102, mediaType: 8, takenAt: 1780000400 });
  const pSingleColPost = makeRawPost({ code: "P_ONE", pk: 103, mediaType: 1, takenAt: 1780000300 });
  const pMultiColReel = makeRawPost({ code: "R_MULTI", pk: 104, mediaType: 2, productType: "clips", takenAt: 1780000200 });
  const pPage2ColPost = makeRawPost({ code: "P_PAGE2", pk: 105, mediaType: 1, takenAt: 1780000100 });

  const mockGql = async (_q, vars) => ({
    viewer: {
      collections_unified_with_auto_collections: !vars.after
        ? {
            edges: [
              { node: { collection_id: "auto_all", collection_name: "All posts", __typename: "AllMediaAutoCollection" } },
              { node: { collection_id: "col_1", collection_name: "Gym", __typename: "MediaCollection" } },
            ],
            page_info: { has_next_page: true, end_cursor: "COL_P2" },
          }
        : {
            edges: [
              { node: { collection_id: "col_2", collection_name: "Fitness", __typename: "MediaCollection" } },
            ],
            page_info: { has_next_page: false, end_cursor: null },
          },
    },
  });

  const mockFetch = async (url) => {
    if (url.startsWith("/api/v1/feed/collection/col_1/posts/")) {
      return { items: [{ media: pSingleColPost }, { media: pMultiColReel }], more_available: false };
    }
    if (url.startsWith("/api/v1/feed/collection/col_2/posts/")) {
      // pMultiColReel duplicated in 2 collections; pPage2ColPost only in page 2 collection
      return { items: [{ media: pMultiColReel }, { media: pPage2ColPost }], more_available: false };
    }
    if (url === "/api/v1/feed/saved/posts/") {
      return {
        items: [{ media: pUnassignedReel }, { media: pSingleColPost }, { media: pUnassignedReel }], // duplicate entry
        more_available: true,
        next_max_id: "SAVED_P2",
      };
    }
    if (url === "/api/v1/feed/saved/posts/?max_id=SAVED_P2") {
      return {
        items: [{ media: pUnassignedCarousel }, { media: pMultiColReel }, { media: pPage2ColPost }],
        more_available: false,
      };
    }
    throw new Error(`Unexpected URL: ${url}`);
  };

  const res = await findUnassignedSavedPosts({
    getCollectionsFn: () => getCollectionsStrict(mockGql),
    paginateSavedFn: (cid, cb) => paginateSavedStrict(cid, cb, mockFetch),
  });

  assert.equal(res.stats.totalSaved, 5);
  assert.equal(res.stats.namedCollectionsCount, 2);
  assert.equal(res.stats.assignedCount, 3);
  assert.equal(res.stats.unassignedCount, 2);
  assert.deepEqual(res.unassignedItems.map((x) => x.shortcode), ["R_NONE", "C_NONE"]);
});

test("2. Incomplete collection pagination (missing cursor) aborts and NEVER produces false unassigned", async () => {
  const mockGql = async () => ({
    viewer: {
      collections_unified_with_auto_collections: {
        edges: [{ node: { collection_id: "col_1", collection_name: "Gym", __typename: "MediaCollection" } }],
        page_info: { has_next_page: true, end_cursor: "" },
      },
    },
  });

  await assert.rejects(
    () => findUnassignedSavedPosts({
      getCollectionsFn: () => getCollectionsStrict(mockGql),
      paginateSavedFn: async () => {},
    }),
    /Could not retrieve complete saved collections/
  );
});

test("3. Failed collection feed retrieval aborts safely", async () => {
  const mockGql = async () => ({
    viewer: {
      collections_unified_with_auto_collections: {
        edges: [{ node: { collection_id: "col_1", collection_name: "Gym", __typename: "MediaCollection" } }],
        page_info: { has_next_page: false, end_cursor: null },
      },
    },
  });
  const mockFetch = async () => {
    throw new Error("429 Too Many Requests");
  };

  await assert.rejects(
    () => findUnassignedSavedPosts({
      getCollectionsFn: () => getCollectionsStrict(mockGql),
      paginateSavedFn: (cid, cb) => paginateSavedStrict(cid, cb, mockFetch),
    }),
    /429 Too Many Requests/
  );
});

test("4. Incomplete saved-post pagination (more_available without next_max_id) aborts safely", async () => {
  const mockGql = async () => ({
    viewer: {
      collections_unified_with_auto_collections: {
        edges: [{ node: { collection_id: "col_1", collection_name: "Gym", __typename: "MediaCollection" } }],
        page_info: { has_next_page: false, end_cursor: null },
      },
    },
  });
  const mockFetch = async (url) => {
    if (url.includes("/collection/col_1/")) {
      return { items: [], more_available: true, next_max_id: "" };
    }
    return { items: [], more_available: false };
  };

  await assert.rejects(
    () => findUnassignedSavedPosts({
      getCollectionsFn: () => getCollectionsStrict(mockGql),
      paginateSavedFn: (cid, cb) => paginateSavedStrict(cid, cb, mockFetch),
    }),
    /Incomplete pagination/
  );
});

test("5. Ambiguous post without ID aborts; post with saved_collection_ids is excluded from unassigned", async () => {
  const mockGql = async () => ({
    viewer: {
      collections_unified_with_auto_collections: {
        edges: [],
        page_info: { has_next_page: false, end_cursor: null },
      },
    },
  });

  // Post missing identifier -> abort
  await assert.rejects(
    () => findUnassignedSavedPosts({
      getCollectionsFn: () => getCollectionsStrict(mockGql),
      paginateSavedFn: async (_cid, cb) => {
        await cb([{ caption: { text: "no id" } }]);
      },
    }),
    /Ambiguous saved post without stable identifier/
  );

  // Post with embedded saved_collection_ids -> NOT classified as unassigned even if collection list missed it
  const res = await findUnassignedSavedPosts({
    getCollectionsFn: () => getCollectionsStrict(mockGql),
    paginateSavedFn: async (_cid, cb) => {
      await cb([makeRawPost({ code: "EMB_COL", pk: 500, savedCollectionIds: ["999"] })]);
    },
  });
  assert.equal(res.unassignedItems.length, 0);
  assert.equal(res.stats.assignedCount, 1);
});

test("6. Empty unassigned result returns 0 items cleanly", async () => {
  const p = makeRawPost({ code: "ONLY_ASSIGNED", pk: 201 });
  const mockGql = async () => ({
    viewer: {
      collections_unified_with_auto_collections: {
        edges: [{ node: { collection_id: "col_1", collection_name: "Tech", __typename: "MediaCollection" } }],
        page_info: { has_next_page: false, end_cursor: null },
      },
    },
  });
  const mockFetch = async () => ({ items: [{ media: p }], more_available: false });

  const res = await findUnassignedSavedPosts({
    getCollectionsFn: () => getCollectionsStrict(mockGql),
    paginateSavedFn: (cid, cb) => paginateSavedStrict(cid, cb, mockFetch),
  });
  assert.equal(res.unassignedItems.length, 0);
  assert.equal(res.stats.unassignedCount, 0);
});

test("7. ZIP filename and internal top-level folder name match Unassigned convention", () => {
  const stamp = "2026-12-11_164500";
  const base = savedExportName("unassigned", "Unassigned Posts", stamp);
  assert.equal(base, `Unassigned_${stamp}`);
  const zipBytes = createZip([
    { path: `${base}/001_2026-12-11_R_NONE/01.mp4`, bytes: new Uint8Array([1, 2, 3]) },
    { path: `${base}/index.json`, bytes: new TextEncoder().encode("{}") },
  ]);
  const text = new TextDecoder("latin1").decode(zipBytes);
  assert.ok(text.includes(`${base}/001_2026-12-11_R_NONE/01.mp4`));
  assert.ok(text.includes(`${base}/index.json`));
});

test("8. IGAllMediaAutoCollection is recognized as auto, excluded from named memberships, and preserves all named collections", async () => {
  const pAssigned = makeRawPost({ code: "ASSIGNED_1", pk: 301 });
  const pUnassigned = makeRawPost({ code: "UNASSIGNED_1", pk: 302 });

  const mockGql = async (_q, vars) => ({
    viewer: {
      collections_unified_with_auto_collections: !vars.after
        ? {
            edges: [
              { node: { collection_id: "ALL_MEDIA_AUTO", collection_name: "All posts", collection_media_count: 2, __typename: "IGAllMediaAutoCollection" } },
              { node: { collection_id: "AUDIO_AUTO", collection_name: "Audio", collection_media_count: 1, __typename: "IGAudioAutoCollection" } },
              { node: { collection_id: "c1", collection_name: "Semi x Gym", collection_media_count: 1, __typename: "MediaCollection" } },
            ],
            page_info: { has_next_page: true, end_cursor: "P2" },
          }
        : {
            edges: [
              { node: { collection_id: "c2", collection_name: "Tips & Tricks!", collection_media_count: 0, __typename: "MediaCollection" } },
            ],
            page_info: { has_next_page: false, end_cursor: null },
          },
    },
  });

  // Verify dropdown-facing getCollectionsStrict returns auto + all named collections across pages
  const cols = await getCollectionsStrict(mockGql);
  const named = cols.filter((c) => !c.auto);
  assert.deepEqual(named.map((c) => c.name), ["Semi x Gym", "Tips & Tricks!"]);
  assert.equal(cols.filter((c) => c.auto).length, 2);

  // Verify unassigned export excludes IGAllMediaAutoCollection from membership union
  const mockFetch = async (url) => {
    if (url.includes("/collection/c1/")) return { items: [{ media: pAssigned }], more_available: false };
    if (url.includes("/collection/c2/")) return { items: [], more_available: false };
    if (url.includes("/saved/posts/")) return { items: [{ media: pAssigned }, { media: pUnassigned }], more_available: false };
    throw new Error(`Unexpected ${url}`);
  };

  const res = await findUnassignedSavedPosts({
    getCollectionsFn: () => getCollectionsStrict(mockGql),
    paginateSavedFn: (cid, cb) => paginateSavedStrict(cid, cb, mockFetch),
  });
  assert.deepEqual(res.unassignedItems.map((x) => x.shortcode), ["UNASSIGNED_1"]);
  assert.equal(res.stats.namedCollectionsCount, 2);
});

test("9. Unknown collection __typename still causes getCollectionsStrict to abort safely", async () => {
  const mockGql = async () => ({
    viewer: {
      collections_unified_with_auto_collections: {
        edges: [
          { node: { collection_id: "x1", collection_name: "Weird", __typename: "UnknownFutureCollectionType" } },
        ],
        page_info: { has_next_page: false, end_cursor: null },
      },
    },
  });

  await assert.rejects(
    () => getCollectionsStrict(mockGql),
    /unrecognized collection type: UnknownFutureCollectionType/
  );
});

test("10. XDTAudioAutoCollection and mixed auto/playlist types are excluded while named collections and dropdown are preserved", async () => {
  const pAssigned = makeRawPost({ code: "A_1", pk: 401 });
  const pUnassigned = makeRawPost({ code: "U_1", pk: 402 });

  const mockGql = async (_q, vars) => ({
    viewer: {
      collections_unified_with_auto_collections: !vars.after
        ? {
            edges: [
              { node: { collection_id: "auto_all", collection_name: "All posts", __typename: "IGAllMediaAutoCollection" } },
              { node: { collection_id: "auto_audio_xdt", collection_name: "Audio", __typename: "XDTAudioAutoCollection" } },
              { node: { collection_id: "auto_playlist_xdt", collection_name: "Playlists", __typename: "XDTPlaylistAutoCollection" } },
              { node: { collection_id: "c1", collection_name: "Gym", __typename: "MediaCollection" } },
            ],
            page_info: { has_next_page: true, end_cursor: "NEXT" },
          }
        : {
            edges: [
              { node: { collection_id: "auto_audio_ig", collection_name: "Audio2", __typename: "IGAudioAutoCollection" } },
              { node: { collection_id: "c2", collection_name: "Tech", collection_type: "MEDIA", __typename: "XDTMediaCollection" } },
            ],
            page_info: { has_next_page: false, end_cursor: null },
          },
    },
  });

  const cols = await getCollectionsStrict(mockGql);
  assert.equal(cols.filter((c) => c.auto).length, 4);
  assert.deepEqual(cols.filter((c) => !c.auto).map((c) => c.name), ["Gym", "Tech"]);

  assert.deepEqual(classifyCollectionNode({ __typename: "XDTAudioAutoCollection" }), { known: true, auto: true });
  assert.deepEqual(classifyCollectionNode({ __typename: "IGAllMediaAutoCollection" }), { known: true, auto: true });
  assert.deepEqual(classifyCollectionNode({ __typename: "MediaCollection" }), { known: true, auto: false });
  assert.deepEqual(classifyCollectionNode({}), { known: false, auto: false });

  const mockFetch = async (url) => {
    if (url.includes("/collection/c1/")) return { items: [{ media: pAssigned }], more_available: false };
    if (url.includes("/collection/c2/")) return { items: [], more_available: false };
    if (url.includes("/saved/posts/")) return { items: [{ media: pAssigned }, { media: pUnassigned }], more_available: false };
    throw new Error(`Unexpected ${url}`);
  };

  const res = await findUnassignedSavedPosts({
    getCollectionsFn: () => getCollectionsStrict(mockGql),
    paginateSavedFn: (cid, cb) => paginateSavedStrict(cid, cb, mockFetch),
  });
  assert.deepEqual(res.unassignedItems.map((x) => x.shortcode), ["U_1"]);
  assert.equal(res.stats.namedCollectionsCount, 2);
});
