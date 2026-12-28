import test from "node:test";
import assert from "node:assert/strict";
import { getCollections } from "../src/igapi.js";

function makeEdge(id, name, count, typename = "MediaCollection") {
  return {
    node: {
      collection_id: id,
      collection_name: name,
      collection_media_count: count,
      __typename: typename,
    },
  };
}

test("1. Multi-page retrieval returns all 39 user collections + auto collections", async () => {
  const page1Edges = [
    makeEdge("auto_1", "All posts", 2262, "AllMediaAutoCollection"),
    ...Array.from({ length: 33 }, (_, i) => makeEdge(`col_${i + 1}`, `Col_${i + 1}`, i + 1)),
  ];
  const page2Edges = [
    makeEdge("col_34", "Suppliments", 21),
    makeEdge("col_35", "Tech", 66),
    makeEdge("col_36", "Tips", 4),
    makeEdge("col_37", "Top", 49),
    makeEdge("col_38", "Torism", 7),
    makeEdge("col_39", "Uncovered", 66),
  ];

  const seenAfter = [];
  const mockGql = async (_query, vars) => {
    seenAfter.push(vars.after || null);
    if (!vars.after) {
      return {
        viewer: {
          collections_unified_with_auto_collections: {
            edges: page1Edges,
            page_info: { has_next_page: true, end_cursor: "CURSOR_P2" },
          },
        },
      };
    }
    assert.equal(vars.after, "CURSOR_P2");
    return {
      viewer: {
        collections_unified_with_auto_collections: {
          edges: page2Edges,
          page_info: { has_next_page: false, end_cursor: null },
        },
      },
    };
  };

  const cols = await getCollections(mockGql);
  assert.deepEqual(seenAfter, [null, "CURSOR_P2"]);
  assert.equal(cols.length, 40);
  assert.equal(cols.filter((c) => c.auto).length, 1);
  assert.equal(cols.filter((c) => !c.auto).length, 39);
  assert.equal(cols[cols.length - 1].name, "Uncovered");
  assert.equal(cols[cols.length - 1].count, 66);
});

test("2. Deduplicates collection IDs across pages", async () => {
  const mockGql = async (_query, vars) => ({
    viewer: {
      collections_unified_with_auto_collections: !vars.after
        ? {
            edges: [makeEdge("101", "Street", 156), makeEdge("102", "Tech", 66)],
            page_info: { has_next_page: true, end_cursor: "C2" },
          }
        : {
            edges: [makeEdge("102", "Tech", 66), makeEdge("103", "Tips", 4)],
            page_info: { has_next_page: false, end_cursor: null },
          },
    },
  });

  const cols = await getCollections(mockGql);
  assert.deepEqual(cols.map((c) => c.id), ["101", "102", "103"]);
});

test("3. Missing end_cursor with has_next_page=true stops safely", async () => {
  let calls = 0;
  const mockGql = async () => {
    calls++;
    return {
      viewer: {
        collections_unified_with_auto_collections: {
          edges: [makeEdge("101", "Street", 156)],
          page_info: { has_next_page: true, end_cursor: "" },
        },
      },
    };
  };

  const cols = await getCollections(mockGql);
  assert.equal(calls, 1);
  assert.equal(cols.length, 1);
});

test("4. Repeated end_cursor prevents infinite loops", async () => {
  let calls = 0;
  const mockGql = async () => {
    calls++;
    return {
      viewer: {
        collections_unified_with_auto_collections: {
          edges: [makeEdge(`id_${calls}`, `Name_${calls}`, 1)],
          page_info: { has_next_page: true, end_cursor: "SAME_CURSOR" },
        },
      },
    };
  };

  const cols = await getCollections(mockGql);
  assert.equal(calls, 2);
  assert.equal(cols.length, 2);
});

test("5. Empty pages return empty array safely", async () => {
  const mockGql = async () => ({
    viewer: {
      collections_unified_with_auto_collections: {
        edges: [],
        page_info: { has_next_page: false, end_cursor: null },
      },
    },
  });

  const cols = await getCollections(mockGql);
  assert.deepEqual(cols, []);
});

test("6. API error propagates cleanly", async () => {
  const mockGql = async () => {
    throw new Error("Instagram GraphQL error (429)");
  };
  await assert.rejects(() => getCollections(mockGql), /429/);
});
