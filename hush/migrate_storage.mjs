// Schema migrator for `chrome.storage.local`.
//
// Runs on every service-worker wake. No-ops after the first run
// thanks to the `configSchemaVersion` gate (kept under that name
// for backward compat; it governs the whole storage schema now,
// not just `config`). Extracted from background.js so it can be
// unit-tested with a mock storage without loading the WASM
// bootstrap.
//
// Version history:
//   v1 -> v2  Rule entries were bare strings ("||ads.example.com");
//             they're now objects `{ value, disabled?, tags?, comment? }`.
//             Migrator converts any bare strings it finds. The Rust
//             side refuses to parse bare strings, so this MUST run
//             before wasm init on any install upgrading from v1.
//   v2 -> v3  No data-format changes. Version bump reserved for the
//             "stamp it now" anchor (see Kovarex-review 2026-04):
//             this is the first version that explicitly governs
//             `options` and `allowlist` in addition to `config`.
//   v3 -> v4  One-shot seed of the `ad-auction` and `cookie-sync`
//             kill-switch entries into `config.__global__.spoof` on
//             existing installs (if not already present), preserving
//             all existing rules and metadata. Empty/fresh installs
//             only receive the version stamp so `sites.json` seeding
//             still runs.
//   v4 -> v5  One-shot seed of the Reddit undisclosed-shilling
//             Phases 1 + 2 `remove` rules under `config["reddit.com"]`
//             on existing installs (if not already present). Empty/
//             fresh installs only receive the version stamp.
//
// Pattern for future migrations:
//   1. Add `async function migrateVN_VN1(storage, current) { ... }`
//      that reads any needed keys, transforms, and writes back.
//   2. Append a `migrate V(current) -> V(current+1)` arm to the
//      chain below.
//   3. Bump CURRENT_SCHEMA_VERSION.
//   4. Update the tests in test/migrate_storage.test.mjs.
//
// Atomic-write contract: every per-step migration writes its
// transformed data AND the new schema-version in a single
// `storage.set()` call. chrome.storage.local guarantees
// per-set-call atomicity, so a crash between steps leaves the
// last-completed version stamped correctly and the next wake
// resumes from there. Splitting the writes would risk "stamped
// version without migrated payload" corruption.

export const CURRENT_SCHEMA_VERSION = 5;

const V4_KILL_SWITCHES = [
  {
    value: "ad-auction",
    tags: ["kill-switch", "ad-auction"],
    comment:
      "Logs header-bidding auction scripts (Prebid/TAM/OpenWrap) and blocks OpenRTB bid requests, including self-hosted endpoints.",
  },
  {
    value: "cookie-sync",
    tags: ["kill-switch", "cookie-sync"],
    comment:
      "Blocks ad-tech cookie-sync / user-sync fetches, pixels, and sync iframes.",
  },
];

const V5_REDDIT_SHILL_REMOVES = [
  {
    value:
      'shreddit-post[is-not-brand-safe][post-type="video"][icon*="/snoovatar/avatars/"]',
    tags: ["site-specific", "shill"],
    comment:
      "Reddit shill Subtype A (outrage-shape video from default-snoovatar account).",
  },
  {
    value:
      'article[data-post-id]:has(shreddit-post[is-not-brand-safe][post-type="video"][icon*="/snoovatar/avatars/"])',
    tags: ["site-specific", "shill"],
    comment: "Reddit shill Subtype A wrapper removal.",
  },
  {
    value:
      'shreddit-post:not([is-not-brand-safe])[post-type="video"][domain="v.redd.it"][icon*="/snoovatar/avatars/"]:is([post-title*="excited about" i], [post-title*="reaction to" i], [post-title*="worth every" i], [post-title*="changed my life" i], [post-title*="i tried" i], [post-title*="i can\'t believe" i])',
    tags: ["site-specific", "shill"],
    comment:
      "Reddit shill Subtype B (wholesome-shape reaction-bait video from default-snoovatar account).",
  },
];

// Rule buckets on SiteConfig. Kept in sync with the `SiteConfig`
// struct in src/types.rs (`hide/remove/block/allow/neuter/silence/
// spoof`). Any new action bucket added to the Rust side needs a
// line here AND a migration-version bump.
const FIELDS = ["block", "allow", "neuter", "silence", "remove", "hide", "spoof"];

/**
 * Migrate storage to the current schema. Idempotent.
 *
 * @param {{ get: (keys: string[]) => Promise<object>, set: (obj: object) => Promise<void> }} storage
 *   A chrome.storage.local-shaped store. Tests pass a mock; production
 *   passes the real `chrome.storage.local`.
 * @returns {Promise<{ skipped: boolean, converted: number, fromVersion: number, toVersion: number }>}
 *   `skipped` true iff no migration was needed (already at CURRENT).
 *   `converted` counts bare-string rule entries rewritten to objects
 *   during the v1->v2 step (0 for wakes that start at v2 or later).
 *   `fromVersion` / `toVersion` bracket the jump made this wake.
 */
export async function migrateStorageSchema(storage) {
  const snapshot = await storage.get(["configSchemaVersion", "config"]);
  const fromVersion = snapshot.configSchemaVersion || 0;
  if (fromVersion >= CURRENT_SCHEMA_VERSION) {
    return {
      skipped: true,
      converted: 0,
      fromVersion,
      toVersion: fromVersion,
    };
  }

  let current = fromVersion;
  let currentConfig = snapshot.config;
  let totalConverted = 0;

  // v0/v1 -> v2: string-to-RuleEntry conversion on config.
  if (current < 2) {
    const res = await migrateV1_V2(storage, currentConfig);
    totalConverted += res.converted;
    currentConfig = res.config;
    current = 2;
  }

  // v2 -> v3: version-bump only (anchor for future per-blob
  // migrations of options / allowlist). No data reshape.
  if (current < 3) {
    await storage.set({ configSchemaVersion: 3 });
    current = 3;
  }

  // v3 -> v4: append `ad-auction` and `cookie-sync` kill-switches to
  // `config.__global__.spoof` on existing installs (idempotent).
  if (current < 4) {
    currentConfig = await migrateV3_V4(storage, currentConfig);
    current = 4;
  }

  // v4 -> v5: append Reddit undisclosed-shilling Phases 1 + 2 remove
  // rules under `config["reddit.com"].remove` on existing installs.
  if (current < 5) {
    currentConfig = await migrateV4_V5(storage, currentConfig);
    current = 5;
  }

  return {
    skipped: false,
    converted: totalConverted,
    fromVersion,
    toVersion: current,
  };
}

/**
 * v1 -> v2: Convert bare-string rule entries inside `config[*][action]`
 * arrays into `{ value: string }` objects. Preserves any entry that
 * is already an object. Writes `config` and `configSchemaVersion = 2`
 * in one atomic set() call.
 */
async function migrateV1_V2(storage, config) {
  if (!config || typeof config !== "object") {
    await storage.set({ configSchemaVersion: 2 });
    return { converted: 0, config };
  }
  const next = {};
  let converted = 0;
  for (const [domain, cfg] of Object.entries(config)) {
    if (!cfg || typeof cfg !== "object" || Array.isArray(cfg)) continue;
    const out = {};
    for (const f of FIELDS) {
      const arr = Array.isArray(cfg[f]) ? cfg[f] : [];
      out[f] = arr.map((e) => {
        if (typeof e === "string") {
          converted++;
          return { value: e };
        }
        if (e && typeof e === "object") return e;
        return { value: String(e || "") };
      });
    }
    next[domain] = out;
  }
  await storage.set({ config: next, configSchemaVersion: 2 });
  return { converted, config: next };
}

/**
 * v3 -> v4: One-shot append of `ad-auction` and `cookie-sync`
 * kill-switches into `config.__global__.spoof` on existing installs.
 * Leaves fresh/empty storage without a `config` key so
 * `seed_config_if_empty` still seeds `sites.json`.
 */
async function migrateV3_V4(storage, config) {
  if (!config || typeof config !== "object" || Array.isArray(config)) {
    await storage.set({ configSchemaVersion: 4 });
    return config;
  }
  const next = { ...config };
  const globalCfg =
    next.__global__ &&
    typeof next.__global__ === "object" &&
    !Array.isArray(next.__global__)
      ? { ...next.__global__ }
      : {};
  const spoof = Array.isArray(globalCfg.spoof) ? globalCfg.spoof.slice() : [];
  const hasKind = (kind) =>
    spoof.some(
      (e) => e === kind || (e && typeof e === "object" && e.value === kind)
    );
  for (const entry of V4_KILL_SWITCHES) {
    if (!hasKind(entry.value)) {
      spoof.push({ ...entry, tags: entry.tags.slice() });
    }
  }
  globalCfg.spoof = spoof;
  next.__global__ = globalCfg;
  await storage.set({ config: next, configSchemaVersion: 4 });
  return next;
}

/**
 * v4 -> v5: One-shot append of Reddit undisclosed-shilling Phases 1 + 2
 * remove rules under `config["reddit.com"].remove` on existing installs.
 * Leaves fresh/empty storage without a `config` key so
 * `seed_config_if_empty` still seeds `sites.json`.
 */
async function migrateV4_V5(storage, config) {
  if (!config || typeof config !== "object" || Array.isArray(config)) {
    await storage.set({ configSchemaVersion: 5 });
    return config;
  }
  const next = { ...config };
  const redditCfg =
    next["reddit.com"] &&
    typeof next["reddit.com"] === "object" &&
    !Array.isArray(next["reddit.com"])
      ? { ...next["reddit.com"] }
      : {};
  const remove = Array.isArray(redditCfg.remove) ? redditCfg.remove.slice() : [];
  const hasSelector = (sel) =>
    remove.some(
      (e) => e === sel || (e && typeof e === "object" && e.value === sel)
    );
  for (const entry of V5_REDDIT_SHILL_REMOVES) {
    if (!hasSelector(entry.value)) {
      remove.push({ ...entry, tags: entry.tags.slice() });
    }
  }
  redditCfg.remove = remove;
  next["reddit.com"] = redditCfg;
  await storage.set({ config: next, configSchemaVersion: 5 });
  return next;
}

// Backward-compat re-export. Older call sites imported
// `migrateConfigSchema` + `CURRENT_SCHEMA_VERSION` from
// migrate_config.mjs. migrate_config.mjs now re-exports from
// here, but keeping the legacy name available under the new
// module too lets internal call sites migrate at their own pace.
export { migrateStorageSchema as migrateConfigSchema };
