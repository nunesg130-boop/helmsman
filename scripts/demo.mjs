#!/usr/bin/env node
// Helmsman demo: the real Helmsman server, wired to built-in fake services.
//
//   npm run demo                 # http://127.0.0.1:4180, sign in as demo / demo
//   npm run demo -- --port 5000
//   npm run demo -- --data ./demo-data   # keep the data between runs
//
// Everything Helmsman normally does runs unchanged: setup, the Jellyfin owner
// sign-in, encrypted credentials, network policy, monitoring, the media model,
// Proxmox and Portainer inventory, the manual and the network map. Only the
// upstream services are fake. They answer from fixed, invented data in this
// process, so no network traffic leaves the machine.
//
// This is a development tool. It lives in scripts/, which the container image
// does not include, and it only listens on loopback.

import http from "node:http";
import { mkdtemp, rm, mkdir } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { deflateSync } from "node:zlib";
import { createHash, randomUUID } from "node:crypto";
import { createBroker, createHttpServer } from "../server/broker.mjs";
import { SecurityError, authorizeSecurityRoute, normalizeSecurityResponse } from "../server/security.mjs";
import { authorizePatchAction, normalizePatchResponse } from "../server/security-patch.mjs";
import { MANUAL_TEMPLATE } from "../src/ui/manual-markdown.js";

const PROJECT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const DEMO_USERNAME = "demo";
const DEMO_PASSWORD = "demo";
const DEMO_SUBNET = "10.77.0.0/24";
const DAY = 86_400_000;

// ---------------------------------------------------------------- options --

function parseArguments(argv) {
  const options = { port: 4180, data: null };
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index];
    if (argument === "--port") options.port = Number(argv[++index]);
    else if (argument === "--data") options.data = argv[++index];
    else if (argument === "--outage") options.outage = true;
    else if (argument === "--stale-security") options.staleSecurity = true;
    else if (argument === "--security-down") options.securityDown = true;
    else if (argument === "--edge-unknown") options.edgeUnknown = true;
    else if (argument === "--patch-stopped") options.patchStopped = true;
    else if (argument === "--help" || argument === "-h") options.help = true;
    else throw new Error(`Unknown option ${argument}. Try --help.`);
  }
  if (!Number.isInteger(options.port) || options.port < 1 || options.port > 65_535) {
    throw new Error("--port must be a TCP port from 1 to 65535.");
  }
  return options;
}

// ------------------------------------------------------------- fake world --

const HOSTS = Object.freeze({
  "jellyfin.helmsman-demo.test": "10.77.0.10",
  "seerr.helmsman-demo.test": "10.77.0.11",
  "radarr.helmsman-demo.test": "10.77.0.12",
  "sonarr.helmsman-demo.test": "10.77.0.13",
  "prowlarr.helmsman-demo.test": "10.77.0.14",
  "bazarr.helmsman-demo.test": "10.77.0.15",
  "qbittorrent.helmsman-demo.test": "10.77.0.16",
  "pve.helmsman-demo.test": "10.77.0.4",
  "portainer.helmsman-demo.test": "10.77.0.20",
  "security.helmsman-demo.test": "10.77.0.21",
  "ai.helmsman-demo.test": "10.77.0.30",
  "ha.helmsman-demo.test": "10.77.0.31"
});

const SERVER_ID = "d3m0d3m0d3m0d3m0d3m0d3m0d3m0d3m0";
const OWNER_ID = "0wn3r0wn3r0wn3r0wn3r0wn3r0wn3r00";
const OWNER_TOKEN = "demo-jellyfin-session-token";

// Invented titles only. tmdb/tvdb ids are arbitrary numbers in a range that
// keeps them distinct from one another.
const MOVIES = [
  { title: "The Lighthouse Keeper's Map", year: 2024, tmdb: 900_001, state: "available", color: [38, 70, 83] },
  { title: "Copper Valley", year: 2023, tmdb: 900_002, state: "available", color: [42, 157, 143] },
  { title: "Night Shift at Orbit Station", year: 2025, tmdb: 900_003, state: "available", color: [233, 196, 106], resume: 0.42 },
  { title: "Paper Kites", year: 2022, tmdb: 900_004, state: "available", color: [244, 162, 97] },
  { title: "A Quiet Harbor", year: 2024, tmdb: 900_005, state: "available", color: [231, 111, 81] },
  { title: "The Glass Orchard", year: 2026, tmdb: 900_006, state: "downloading", color: [96, 108, 56], progress: 0.63 },
  { title: "Saltwater Radio", year: 2026, tmdb: 900_007, state: "requested", color: [40, 54, 24] },
  { title: "Midnight Cartographers", year: 2026, tmdb: 900_008, state: "upcoming", color: [188, 108, 37], releaseInDays: 6 },
  { title: "Ferris & the Fog", year: 2025, tmdb: 900_009, state: "available", color: [69, 123, 157], subtitlesMissing: true },
  { title: "Thirteen Lanterns", year: 2026, tmdb: 900_010, state: "upcoming", color: [29, 53, 87], releaseInDays: 19 }
];

const SERIES = [
  { title: "Harborlight", year: 2023, tmdb: 910_001, tvdb: 810_001, state: "available", color: [131, 56, 236], nextUp: true },
  { title: "The Understairs Club", year: 2024, tmdb: 910_002, tvdb: 810_002, state: "available", color: [58, 134, 255] },
  { title: "Static Bloom", year: 2025, tmdb: 910_003, tvdb: 810_003, state: "downloading", color: [255, 0, 110], progress: 0.28 },
  { title: "Ridgeline Rescue", year: 2026, tmdb: 910_004, tvdb: 810_004, state: "upcoming", color: [251, 86, 7], releaseInDays: 2 },
  { title: "Low Tide Detectives", year: 2025, tmdb: 910_005, tvdb: 810_005, state: "requested", color: [255, 190, 11] }
];

function slug(value) {
  return value.toLowerCase().replace(/[^a-z0-9]+/gu, "-").replace(/^-|-$/gu, "");
}

function hex32(value) {
  return createHash("sha256").update(value).digest("hex").slice(0, 32);
}

function torrentHash(value) {
  return createHash("sha1").update(value).digest("hex");
}

function isoDaysFromNow(days) {
  return new Date(Date.now() + days * DAY).toISOString();
}

function dateOnly(days) {
  return isoDaysFromNow(days).slice(0, 10);
}

const ALL = [
  ...MOVIES.map((item, index) => ({ ...item, kind: "movie", arrId: index + 1 })),
  ...SERIES.map((item, index) => ({ ...item, kind: "series", arrId: index + 1 }))
].map((item) => ({ ...item, jellyfinId: hex32(`jf-${item.title}`), imageTag: hex32(`tag-${item.title}`), slug: slug(item.title) }));

const inLibrary = (item) => item.state === "available";

// A tiny solid-colour PNG used for every poster, so artwork loading works end
// to end without bundling any real artwork.
function posterPng([red, green, blue]) {
  const width = 2;
  const height = 3;
  const raw = Buffer.alloc((width * 3 + 1) * height);
  for (let row = 0; row < height; row += 1) {
    const offset = row * (width * 3 + 1);
    raw[offset] = 0;
    for (let column = 0; column < width; column += 1) {
      raw[offset + 1 + column * 3] = red;
      raw[offset + 2 + column * 3] = green;
      raw[offset + 3 + column * 3] = blue;
    }
  }
  const crcTable = Array.from({ length: 256 }, (_, n) => {
    let c = n;
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    return c >>> 0;
  });
  const crc = (bytes) => {
    let c = 0xffffffff;
    for (const byte of bytes) c = crcTable[(c ^ byte) & 0xff] ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
  };
  const chunk = (type, data) => {
    const length = Buffer.alloc(4);
    length.writeUInt32BE(data.length);
    const body = Buffer.concat([Buffer.from(type, "ascii"), data]);
    const checksum = Buffer.alloc(4);
    checksum.writeUInt32BE(crc(body));
    return Buffer.concat([length, body, checksum]);
  };
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header[8] = 8;
  header[9] = 2;
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", header),
    chunk("IDAT", deflateSync(raw)),
    chunk("IEND", Buffer.alloc(0))
  ]);
}

function artworkFor(service, upstreamPath) {
  const kind = service === "radarr" ? "movie" : service === "sonarr" ? "series" : null;
  const match = ALL.find((item) => upstreamPath.includes(item.jellyfinId)
    || upstreamPath.includes(`/${item.slug}.`)
    || (kind === item.kind && upstreamPath.includes(`/MediaCover/${item.arrId}/`)));
  return posterPng(match?.color || [90, 90, 110]);
}

// --------------------------------------------------------- media upstreams --

function jellyfinItem(item, extra = {}) {
  return {
    Id: item.jellyfinId,
    Name: item.title,
    Type: item.kind === "movie" ? "Movie" : "Series",
    ProductionYear: item.year,
    PremiereDate: `${item.year}-03-01T00:00:00.0000000Z`,
    DateCreated: isoDaysFromNow(-(item.arrId + (item.kind === "movie" ? 0 : 3))),
    ProviderIds: { Tmdb: String(item.tmdb), ...(item.tvdb ? { Tvdb: String(item.tvdb) } : {}) },
    ImageTags: { Primary: item.imageTag },
    UserData: { PlaybackPositionTicks: 0, Played: false, ...(extra.UserData || {}) },
    ...extra
  };
}

function jellyfinUser() {
  return {
    Id: OWNER_ID,
    Name: DEMO_USERNAME,
    ServerId: SERVER_ID,
    Policy: { IsAdministrator: true, IsDisabled: false }
  };
}

function jellyfin(upstreamPath, method, body) {
  if (upstreamPath === "/System/Info/Public" || upstreamPath === "/System/Info") {
    return { Id: SERVER_ID, ServerName: "Demo Jellyfin", Version: "10.11.2", ProductName: "Jellyfin Server" };
  }
  if (upstreamPath === "/Users/AuthenticateByName" && method === "POST") {
    let credentials = {};
    try { credentials = JSON.parse(body.toString("utf8")); } catch { /* treated as wrong */ }
    if (credentials.Username !== DEMO_USERNAME || credentials.Pw !== DEMO_PASSWORD) return { status: 401, json: {} };
    return { AccessToken: OWNER_TOKEN, ServerId: SERVER_ID, User: jellyfinUser() };
  }
  if (upstreamPath === "/Users/Me") return jellyfinUser();
  if (upstreamPath === "/Sessions/Logout") return { status: 204, json: null };
  const library = ALL.filter(inLibrary);
  if (upstreamPath === "/Items") return { Items: library.map((item) => jellyfinItem(item)), TotalRecordCount: library.length };
  if (upstreamPath === "/Items/Latest") return library.slice(0, 8).map((item) => jellyfinItem(item));
  if (upstreamPath === "/UserItems/Resume") {
    const items = library.filter((item) => item.resume).map((item) => jellyfinItem(item, {
      UserData: { PlaybackPositionTicks: 36_000_000_000 * item.resume, PlayedPercentage: item.resume * 100, Played: false },
      RunTimeTicks: 72_000_000_000
    }));
    return { Items: items, TotalRecordCount: items.length };
  }
  if (upstreamPath === "/Shows/NextUp") {
    const items = library.filter((item) => item.nextUp).map((item) => ({
      Id: hex32(`ep-${item.title}`),
      Name: "The Second Light",
      Type: "Episode",
      SeriesId: item.jellyfinId,
      SeriesName: item.title,
      ParentIndexNumber: 2,
      IndexNumber: 4,
      ProviderIds: {},
      ImageTags: {},
      SeriesPrimaryImageTag: item.imageTag
    }));
    return { Items: items, TotalRecordCount: items.length };
  }
  if (upstreamPath === "/Sessions") return [];
  if (/\/Images\//u.test(upstreamPath)) return { image: artworkFor("jellyfin", upstreamPath) };
  return { status: 404, json: {} };
}

function seerrMedia(item) {
  return {
    mediaType: item.kind === "movie" ? "movie" : "tv",
    tmdbId: item.tmdb,
    ...(item.tvdb ? { tvdbId: item.tvdb } : {}),
    status: item.state === "available" ? 5 : item.state === "downloading" ? 3 : 2
  };
}

function seerr(upstreamPath) {
  if (upstreamPath === "/api/v1/status") return { version: "2.7.3", commitTag: "demo" };
  if (upstreamPath === "/api/v1/auth/me") return { id: 1, displayName: "demo", permissions: 2 };
  const requested = ALL.filter((item) => item.state !== "available" || item.arrId % 3 === 0);
  if (upstreamPath === "/api/v1/request/count") {
    return {
      total: requested.length,
      pending: requested.filter((item) => item.state === "requested").length,
      approved: requested.filter((item) => item.state !== "requested").length,
      processing: requested.filter((item) => item.state === "downloading").length,
      available: requested.filter(inLibrary).length
    };
  }
  if (upstreamPath === "/api/v1/request") {
    return {
      pageInfo: { pages: 1, pageSize: 200, results: requested.length, page: 1 },
      results: requested.map((item, index) => ({
        id: 100 + index,
        type: item.kind === "movie" ? "movie" : "tv",
        status: item.state === "requested" ? 1 : 2,
        createdAt: isoDaysFromNow(-(index + 1)),
        updatedAt: isoDaysFromNow(-index),
        requestedBy: { id: 1, displayName: "demo" },
        ...(item.kind === "series" ? { seasons: [{ seasonNumber: 1, status: 2 }] } : {}),
        media: { ...seerrMedia(item), title: item.title, posterPath: `/${item.slug}.png` }
      }))
    };
  }
  if (upstreamPath === "/api/v1/discover/trending") {
    return {
      page: 1,
      totalPages: 1,
      results: ALL.map((item) => ({
        id: item.tmdb,
        mediaType: item.kind === "movie" ? "movie" : "tv",
        ...(item.kind === "movie" ? { title: item.title, releaseDate: `${item.year}-03-01` } : { name: item.title, firstAirDate: `${item.year}-03-01` }),
        overview: `An invented ${item.kind === "movie" ? "film" : "series"} used by the Helmsman demo.`,
        posterPath: `/${item.slug}.png`,
        mediaInfo: { status: seerrMedia(item).status }
      }))
    };
  }
  if (/\.(?:png|jpe?g|webp)$/u.test(upstreamPath)) return { image: artworkFor("seerr", upstreamPath) };
  return { status: 404, json: {} };
}

function arr(service, upstreamPath, method = "GET", body = Buffer.alloc(0)) {
  if (faults.has(service)) return { status: 503, json: {} };
  const indexers = arrIndexers(upstreamPath, method, body);
  if (indexers) return indexers;
  const movies = service === "radarr";
  const items = ALL.filter((item) => item.kind === (movies ? "movie" : "series"));
  if (upstreamPath === "/api/v3/system/status") {
    return { appName: movies ? "Radarr" : "Sonarr", version: movies ? "6.0.4.10291" : "4.0.15.2941" };
  }
  if (upstreamPath === "/api/v3/health") {
    return movies ? [] : [{ source: "IndexerSearchCheck", type: "notice", message: "Demo notice: one indexer is slow to respond." }];
  }
  if (upstreamPath === "/api/v3/movie" || upstreamPath === "/api/v3/series") {
    return items.filter((item) => item.state !== "requested").map((item) => ({
      id: item.arrId,
      title: item.title,
      year: item.year,
      tmdbId: item.tmdb,
      ...(item.tvdb ? { tvdbId: item.tvdb } : {}),
      monitored: true,
      ...(movies ? { hasFile: inLibrary(item) } : (() => {
        const files = inLibrary(item) ? 8 : item.state === "downloading" ? 2 : 0;
        return {
          statistics: { episodeFileCount: files, episodeCount: 8, totalEpisodeCount: 10, percentOfEpisodes: Math.round((files / 8) * 100) },
          seasons: [{ seasonNumber: 1, monitored: true, statistics: { episodeFileCount: files, episodeCount: 8 } }]
        };
      })()),
      added: isoDaysFromNow(-(item.arrId + 2)),
      images: [{ coverType: "poster", url: `/MediaCover/${item.arrId}/poster.jpg?lastWrite=63893491200000000${item.arrId}` }]
    }));
  }
  if (upstreamPath === "/api/v3/queue") {
    const records = items.filter((item) => item.state === "downloading").map((item, index) => ({
      id: 500 + index + (movies ? 0 : 50),
      ...(movies
        ? { movieId: item.arrId, movie: { id: item.arrId, title: item.title, year: item.year, tmdbId: item.tmdb } }
        : { seriesId: item.arrId, series: { id: item.arrId, title: item.title, year: item.year, tvdbId: item.tvdb, tmdbId: item.tmdb },
          episode: { seasonNumber: 1, episodeNumber: 3, title: "Episode three" } }),
      downloadId: torrentHash(item.title).toUpperCase(),
      title: `${item.title.replace(/\s+/gu, ".")}.${item.year}`,
      ...(stalledQueues.has(service) && index === 0
        ? { status: "warning", trackedDownloadStatus: "warning", trackedDownloadState: "downloading", errorMessage: "The download is stalled with no connections" }
        : { status: "downloading", trackedDownloadStatus: "ok", trackedDownloadState: "downloading" }),
      size: 4_000_000_000,
      sizeleft: Math.round(4_000_000_000 * (1 - item.progress)),
      timeleft: "00:24:00",
      protocol: "torrent",
      downloadClient: "qBittorrent"
    }));
    return { page: 1, pageSize: 500, totalRecords: records.length, records };
  }
  if (upstreamPath === "/api/v3/calendar") {
    return items.filter((item) => item.releaseInDays).map((item) => (movies
      ? { id: item.arrId, title: item.title, year: item.year, tmdbId: item.tmdb, monitored: true, hasFile: false, digitalRelease: isoDaysFromNow(item.releaseInDays) }
      : {
        id: 700 + item.arrId,
        seriesId: item.arrId,
        title: "Pilot",
        seasonNumber: 1,
        episodeNumber: 1,
        airDateUtc: isoDaysFromNow(item.releaseInDays),
        airDate: dateOnly(item.releaseInDays),
        hasFile: false,
        monitored: true,
        series: { id: item.arrId, title: item.title, year: item.year, tvdbId: item.tvdb, tmdbId: item.tmdb }
      }));
  }
  if (upstreamPath.includes("/MediaCover/")) return { image: artworkFor(service, upstreamPath) };
  return { status: 404, json: {} };
}

// Demo indexers. Their `fields` hold a fake secret so tests can prove
// Helmsman never passes indexer settings on.
const DEMO_INDEXER_SECRET = "demo-indexer-secret-0123456789abcdef";
const INDEXERS = [
  { id: 1, name: "Example Public Tracker", protocol: "torrent", privacy: "public", priority: 25 },
  { id: 2, name: "Example Private Tracker", protocol: "torrent", privacy: "private", priority: 10 },
  { id: 3, name: "Example Usenet", protocol: "usenet", privacy: "private", priority: 20 }
];
const failingIndexers = new Set();
const indexerFailures = new Map();

function indexerRecord(indexer) {
  return { ...indexer, enable: true, implementation: "Cardigann", fields: [{ name: "apiKey", value: DEMO_INDEXER_SECRET }] };
}

function prowlarr(upstreamPath, method = "GET", body = Buffer.alloc(0)) {
  if (upstreamPath === "/api/v1/system/status") return { appName: "Prowlarr", version: "2.1.5.5216" };
  // An update notice: shown under Updates, never as a health warning.
  if (upstreamPath === "/api/v1/health") return [{ source: "UpdateCheck", type: "warning", message: "New update is available: 2.2.0.5300" }];
  if (upstreamPath === "/api/v1/indexerstatus") {
    return [...failingIndexers].map((id) => ({
      id,
      indexerId: id,
      initialFailure: indexerFailures.get(id),
      mostRecentFailure: new Date().toISOString(),
      disabledTill: new Date(Date.now() + 30 * 60_000).toISOString()
    }));
  }
  if (upstreamPath === "/api/v1/indexer" && method === "GET") return INDEXERS.map(indexerRecord);
  const single = /^\/api\/v1\/indexer\/(\d+)$/u.exec(upstreamPath);
  if (single && method === "GET") {
    const indexer = INDEXERS.find(({ id }) => id === Number(single[1]));
    return indexer ? indexerRecord(indexer) : { status: 404, json: {} };
  }
  if (upstreamPath === "/api/v1/indexerstats") {
    return { indexers: INDEXERS.map(({ id, name }) => ({ indexerId: id, indexerName: name, numberOfQueries: 40 * id, numberOfGrabs: 3 * id, numberOfFailedQueries: failingIndexers.has(id) ? 6 : 0, averageResponseTime: 300 + id * 120 })) };
  }
  if (upstreamPath === "/api/v1/applications" && method === "GET") {
    return [
      { id: 1, name: "Sonarr", implementationName: "Sonarr", syncLevel: "fullSync", fields: [{ name: "apiKey", value: DEMO_INDEXER_SECRET }] },
      { id: 2, name: "Radarr", implementationName: "Radarr", syncLevel: "fullSync", fields: [{ name: "apiKey", value: DEMO_INDEXER_SECRET }] }
    ];
  }
  const failure = [{ propertyName: "BaseUrl", errorMessage: "Unable to connect to indexer: the site answered with a Cloudflare challenge", severity: "error" }];
  if (upstreamPath === "/api/v1/indexer/test" && method === "POST") {
    let id = null;
    try {
      id = JSON.parse(body.toString("utf8")).id;
    } catch {
      return { status: 400, json: [] };
    }
    return failingIndexers.has(id) ? { status: 400, json: failure } : {};
  }
  if (upstreamPath === "/api/v1/indexer/testall" && method === "POST") {
    const results = INDEXERS.map(({ id }) => ({ id, isValid: !failingIndexers.has(id), validationFailures: failingIndexers.has(id) ? failure : [] }));
    return results.every(({ isValid }) => isValid) ? results : { status: 400, json: results };
  }
  if (upstreamPath === "/api/v1/applications/testall" && method === "POST") {
    return [{ id: 1, isValid: true, validationFailures: [] }, { id: 2, isValid: true, validationFailures: [] }];
  }
  if (upstreamPath === "/api/v1/command" && method === "POST") return { status: 201, json: { id: 1, name: "ApplicationIndexerSync" } };
  return { status: 404, json: {} };
}

// An indexer starts failing in Prowlarr, as when a tracker's site is down.
function failIndexer(name = "Example Public Tracker") {
  const indexer = INDEXERS.find((candidate) => candidate.name === name);
  if (!indexer) throw new Error(`The demo has no indexer called ${name}.`);
  failingIndexers.add(indexer.id);
  indexerFailures.set(indexer.id, new Date().toISOString());
}

function recoverIndexer(name = "Example Public Tracker") {
  const indexer = INDEXERS.find((candidate) => candidate.name === name);
  if (indexer) failingIndexers.delete(indexer.id);
}

// Radarr's and Sonarr's indexers, as Prowlarr syncs them: they fail along
// with the Prowlarr indexer of the same name.
function arrIndexers(upstreamPath, method, body) {
  const record = (indexer) => ({ id: indexer.id, name: `${indexer.name} (Prowlarr)`, protocol: indexer.protocol, priority: indexer.priority, enableRss: true, enableAutomaticSearch: true, enableInteractiveSearch: true, implementation: "Torznab", fields: [{ name: "apiKey", value: DEMO_INDEXER_SECRET }] });
  const failure = [{ propertyName: "BaseUrl", errorMessage: "Unable to connect to indexer, check the log above the ValidationFailure for more details", severity: "error" }];
  if (upstreamPath === "/api/v3/indexer" && method === "GET") return INDEXERS.map(record);
  if (upstreamPath === "/api/v3/indexerstatus") {
    return [...failingIndexers].map((id) => ({ id, indexerId: id, initialFailure: indexerFailures.get(id), mostRecentFailure: new Date().toISOString(), disabledTill: new Date(Date.now() + 15 * 60_000).toISOString() }));
  }
  const single = /^\/api\/v3\/indexer\/(\d+)$/u.exec(upstreamPath);
  if (single && method === "GET") {
    const indexer = INDEXERS.find(({ id }) => id === Number(single[1]));
    return indexer ? record(indexer) : { status: 404, json: {} };
  }
  if (upstreamPath === "/api/v3/indexer/test" && method === "POST") {
    let id = null;
    try {
      id = JSON.parse(body.toString("utf8")).id;
    } catch {
      return { status: 400, json: [] };
    }
    return failingIndexers.has(id) ? { status: 400, json: failure } : {};
  }
  if (upstreamPath === "/api/v3/indexer/testall" && method === "POST") {
    const results = INDEXERS.map(({ id }) => ({ id, isValid: !failingIndexers.has(id), validationFailures: failingIndexers.has(id) ? failure : [] }));
    return results.every(({ isValid }) => isValid) ? results : { status: 400, json: results };
  }
  return null;
}

function bazarr(upstreamPath) {
  if (upstreamPath === "/api/system/status") return { data: { bazarr_version: "1.5.3" } };
  if (upstreamPath === "/api/system/health") return { data: [] };
  if (upstreamPath === "/api/movies/wanted") {
    const wanted = ALL.filter((item) => item.kind === "movie" && item.subtitlesMissing);
    return {
      total: wanted.length,
      data: wanted.map((item) => ({ radarrId: item.arrId, title: item.title, tmdbId: item.tmdb, missing_subtitles: [{ name: "English", code2: "en" }] }))
    };
  }
  if (upstreamPath === "/api/episodes/wanted") return { total: 0, data: [] };
  return { status: 404, json: {} };
}

function qbittorrent(upstreamPath) {
  if (upstreamPath === "/api/v2/app/version") return { text: "v5.1.2" };
  if (upstreamPath === "/api/v2/transfer/info") {
    return { connection_status: "connected", dl_info_speed: 6_400_000, up_info_speed: 420_000, dht_nodes: 312 };
  }
  if (upstreamPath === "/api/v2/torrents/info") {
    const downloading = ALL.filter((item) => item.state === "downloading").map((item) => ({
      hash: torrentHash(item.title),
      name: `${item.title.replace(/\s+/gu, ".")}.${item.year}`,
      state: "downloading",
      progress: item.progress,
      dlspeed: 3_200_000,
      upspeed: 120_000,
      eta: 1_440,
      size: 4_000_000_000,
      category: item.kind === "movie" ? "radarr" : "sonarr",
      added_on: Math.floor((Date.now() - DAY) / 1000)
    }));
    const seeding = ALL.filter(inLibrary).slice(0, 3).map((item) => ({
      hash: torrentHash(`seed-${item.title}`),
      name: `${item.title.replace(/\s+/gu, ".")}.${item.year}`,
      state: "uploading",
      progress: 1,
      dlspeed: 0,
      upspeed: 100_000,
      eta: 8_640_000,
      size: 3_000_000_000,
      category: item.kind === "movie" ? "radarr" : "sonarr",
      added_on: Math.floor((Date.now() - 5 * DAY) / 1000)
    }));
    return [...downloading, ...seeding];
  }
  return { status: 404, json: {} };
}

const MEDIA = { jellyfin, seerr, radarr: (p, m, b) => arr("radarr", p, m, b), sonarr: (p, m, b) => arr("sonarr", p, m, b), prowlarr, bazarr, qbittorrent };

function upstreamResponse(result) {
  if (result && Buffer.isBuffer(result.image)) {
    return { status: 200, body: result.image, contentType: "image/png", cookies: [] };
  }
  if (result && typeof result.text === "string") {
    return { status: 200, body: Buffer.from(result.text, "utf8"), contentType: "text/plain", cookies: [] };
  }
  if (result && Number.isInteger(result.status)) {
    return {
      status: result.status,
      body: Buffer.from(result.json === null ? "" : JSON.stringify(result.json), "utf8"),
      contentType: "application/json",
      cookies: []
    };
  }
  return { status: 200, body: Buffer.from(JSON.stringify(result), "utf8"), contentType: "application/json", cookies: [] };
}

async function dispatchUpstream({ route, request, body }) {
  const handler = MEDIA[route.service];
  if (!handler) return upstreamResponse({ status: 404, json: {} });
  return upstreamResponse(handler(route.upstreamPath, request?.method || route.method, body || Buffer.alloc(0)));
}

// Media actions (retry, search, blocklist) are accepted. Blocklisting a
// stalled download clears it, as the replacement search would.
async function dispatchMediaAction({ route } = {}) {
  if (route?.operation === "blocklistAndSearch") stalledQueues.delete(route.service);
  return { status: 201, body: Buffer.from("{}", "utf8"), contentType: "application/json", cookies: [] };
}

// ------------------------------------------------ infrastructure upstreams --

const GUESTS = [
  { vmid: 100, type: "qemu", node: "pve-1", name: "media", status: "running", cpu: 0.18, maxcpu: 6, mem: 7_200_000_000, maxmem: 12_000_000_000, disk: 40_000_000_000, maxdisk: 120_000_000_000, uptime: 9 * 86_400 },
  { vmid: 101, type: "lxc", node: "pve-1", name: "requests", status: "running", cpu: 0.03, maxcpu: 2, mem: 600_000_000, maxmem: 2_000_000_000, disk: 3_000_000_000, maxdisk: 16_000_000_000, uptime: 9 * 86_400 },
  { vmid: 102, type: "lxc", node: "pve-1", name: "dns", status: "running", cpu: 0.01, maxcpu: 1, mem: 180_000_000, maxmem: 512_000_000, disk: 1_200_000_000, maxdisk: 8_000_000_000, uptime: 21 * 86_400 },
  { vmid: 200, type: "qemu", node: "pve-2", name: "home-automation", status: "running", cpu: 0.07, maxcpu: 2, mem: 2_400_000_000, maxmem: 4_000_000_000, disk: 18_000_000_000, maxdisk: 32_000_000_000, uptime: 4 * 86_400 },
  { vmid: 201, type: "lxc", node: "pve-2", name: "nvr", status: "running", cpu: 0.31, maxcpu: 4, mem: 3_800_000_000, maxmem: 8_000_000_000, disk: 9_000_000_000, maxdisk: 20_000_000_000, uptime: 4 * 86_400 },
  { vmid: 202, type: "qemu", node: "pve-2", name: "sandbox", status: "stopped", maxcpu: 2, maxmem: 4_000_000_000, maxdisk: 32_000_000_000 }
];

function proxmox(routeId, node) {
  const now = Math.floor(Date.now() / 1000);
  const nodes = [
    { node: "pve-1", status: "online", cpu: 0.21, maxcpu: 16, mem: 22_000_000_000, maxmem: 64_000_000_000, disk: 60_000_000_000, maxdisk: 240_000_000_000, uptime: 21 * 86_400 },
    { node: "pve-2", status: "online", cpu: 0.12, maxcpu: 8, mem: 9_000_000_000, maxmem: 32_000_000_000, disk: 30_000_000_000, maxdisk: 240_000_000_000, uptime: 4 * 86_400 }
  ];
  switch (routeId) {
    case "permissions": return { data: { "/": { "Sys.Audit": 1, "VM.Audit": 1, "VM.PowerMgmt": 1 } } };
    case "version": return { data: { version: "9.0.6", release: "9.0" } };
    case "clusterStatus": return {
      data: [
        { type: "cluster", name: "demo-cluster", nodes: 2, quorate: 1 },
        { type: "node", name: "pve-1", nodeid: 1, online: 1, local: 1 },
        { type: "node", name: "pve-2", nodeid: 2, online: 1, local: 0 }
      ]
    };
    case "nodes": return { data: nodes.map(({ node: name, status, uptime, maxcpu, maxmem, maxdisk }) => ({ node: name, status, uptime, maxcpu, maxmem, maxdisk })) };
    case "nodeResources": return { data: nodes };
    case "guests": return { data: GUESTS };
    case "storage": return {
      data: [
        { node: "pve-1", storage: "local-zfs", status: "available", disk: 410_000_000_000, maxdisk: 900_000_000_000 },
        { node: "pve-2", storage: "local-zfs", status: "available", disk: 120_000_000_000, maxdisk: 450_000_000_000 },
        { node: "pve-1", storage: "backups", status: "available", disk: 1_100_000_000_000, maxdisk: 4_000_000_000_000 }
      ]
    };
    case "tasks": return { data: [{ type: "qmstart", node, status: "OK", endtime: now - 3_600 }] };
    case "backups": return {
      data: GUESTS.filter((guest) => guest.node === node && guest.status === "running")
        .map((guest) => ({ type: "vzdump", id: guest.vmid, node, status: "OK", endtime: now - 6 * 3_600 }))
    };
    default: return null;
  }
}

async function dispatchProxmox({ route }) {
  const result = proxmox(route.routeId, route.node);
  if (!result) return { status: 404, body: Buffer.from("{}", "utf8"), contentType: "application/json" };
  return { status: 200, body: Buffer.from(JSON.stringify(result), "utf8"), contentType: "application/json" };
}

const CONTAINERS = ["jellyfin", "radarr", "sonarr", "prowlarr", "bazarr", "qbittorrent", "seerr", "helmsman"].map((name, index) => ({
  Id: createHash("sha256").update(name).digest("hex"),
  Names: [`/${name}`],
  Image: `example/${name}:latest`,
  State: name === "bazarr" ? "exited" : "running",
  Status: name === "bazarr" ? "Exited (0) 2 hours ago" : `Up ${index + 2} days`,
  Created: Math.floor((Date.now() - 30 * DAY) / 1000),
  Labels: { "com.docker.compose.project": name === "helmsman" ? "helmsman" : "media" }
}));

function portainer(routeId) {
  switch (routeId) {
    case "systemStatus": return { Version: "2.33.1" };
    case "legacyStatus": return { Version: "2.33.1" };
    case "identity": return { Id: 1, Username: "helmsman" };
    case "environments": return [{ Id: 1, Name: "media-host", Status: 1, ContainerEngine: "Docker", Type: 1 }];
    case "stacks": return [
      { Id: 1, Name: "media", Status: 1, EndpointId: 1 },
      { Id: 2, Name: "helmsman", Status: 1, EndpointId: 1 }
    ];
    case "containers": return CONTAINERS;
    default: return null;
  }
}

async function dispatchPortainer({ route }) {
  if (route.actionId === "container") {
    const container = CONTAINERS.find((entry) => entry.Id === route.containerId);
    if (!container) return { status: 404, body: Buffer.alloc(0), contentType: "application/json" };
    if (route.operation === "stop") {
      container.State = "exited";
      container.Status = "Exited (0) Less than a second ago";
    } else {
      repairContainer(container);
    }
    return { status: 204, body: Buffer.alloc(0), contentType: "application/json" };
  }
  const result = portainer(route.routeId);
  if (!result) return { status: 404, body: Buffer.from("{}", "utf8"), contentType: "application/json" };
  return { status: 200, body: Buffer.from(JSON.stringify(result), "utf8"), contentType: "application/json" };
}

// A stand-in helmsman-security engine. It answers the fixed route table with
// bodies shaped like the engine's documented responses, run through the same
// normaliser the real transport uses. Unknown routes fail as they would.
const DEMO_SECURITY_PIN = "5ec0".repeat(16);

// `setSecurityStale(true)` makes the engine report a plan it could not
// refresh (older, flagged stale), so the stale banner can be seen.
let securityStale = false;
function setSecurityStale(value = true) {
  securityStale = Boolean(value);
}

// `setSecurityDown(true)` makes the engine unreachable: every read fails as a
// refused connection would, so Helmsman serves its last good data under the
// outage banner.
let securityDown = false;
function setSecurityDown(value = true) {
  securityDown = Boolean(value);
}

// `setEdgeUnknown(true)` makes the engine lose CrowdSec and the Wazuh alert
// reader, so the edge card's history wording and "may be out of date" show.
let edgeUnknown = false;
function setEdgeUnknown(value = true) {
  edgeUnknown = Boolean(value);
}

const SECURITY_DAY = 86_400_000;
const SECURITY_TARGETS = Object.freeze({
  proxy: { assetKey: "lxc-proxy", assetName: "Caddy proxy", container: "caddy" },
  media: { assetKey: "vm-media", assetName: "Media server", container: "jellyfin" },
  files: { assetKey: "lxc-files", assetName: "File sync", container: "opencloud" },
  db: { assetKey: "lxc-db", assetName: "Database host", container: "postgres" },
  dns: { assetKey: "lxc-dns", assetName: "DNS filter", container: "adguard" },
  nas: { assetKey: "host-norco", assetName: "norco", container: "" }
});

function securityItems(now) {
  const counts = (findings, kev = 0, likely = 0) => ({ findings, flaws: findings, packages: Math.max(1, findings - 1), kev, kevUnknown: 0, likely, fixUnknown: 0 });
  return [
    { id: "a1b2c3d4e5f60718", kind: "image", tier: 1, effort: "quick", target: SECURITY_TARGETS.proxy, action: "Pull the newest Caddy image and restart the container", why: "Caddy is reachable from the internet and has a flaw that attackers are using right now.", counts: counts(3, 2, 1), kevCves: ["CVE-2024-12801", "CVE-2024-30915"], evidenceAt: now - 3_600_000, state: "open", firstSeenAt: now - 2 * SECURITY_DAY, lastSeenAt: now - 600_000 },
    { id: "b2c3d4e5f6071829", kind: "image", tier: 1, effort: "work", target: SECURITY_TARGETS.media, action: "Move Jellyfin to a supported base image", why: "The image's operating system no longer gets security fixes and has an actively exploited flaw.", counts: counts(9, 1, 3), kevCves: ["CVE-2023-44487"], evidenceAt: now - 3_600_000, state: "open", firstSeenAt: now - 9 * SECURITY_DAY, lastSeenAt: now - 600_000 },
    { id: "c3d4e5f607182930", kind: "image", tier: 2, effort: "quick", target: SECURITY_TARGETS.files, action: "Update OpenCloud to the latest patch release", why: "Two high-severity flaws have fixes available and the service is reachable from your home network.", counts: counts(4, 0, 2), kevCves: [], evidenceAt: now - 3_600_000, state: "open", firstSeenAt: now - 5 * SECURITY_DAY, lastSeenAt: now - 600_000 },
    { id: "d4e5f60718293041", kind: "check", tier: 2, effort: "work", target: { ...SECURITY_TARGETS.db, checkId: "ssh-password-auth" }, action: "Turn off SSH password sign-in on the database host", why: "Anyone on the network can try passwords against SSH.", counts: counts(1), kevCves: [], evidenceAt: now - 7_200_000, state: "unverified", stateReason: "The last scan of this host is two days old, so this may already be fixed.", firstSeenAt: now - 12 * SECURITY_DAY, lastSeenAt: now - 7_200_000 },
    { id: "e5f6071829304152", kind: "image", tier: 3, effort: "quick", target: SECURITY_TARGETS.dns, action: "Apply the routine package updates in the DNS filter image", why: "Several low-risk package updates are waiting.", counts: counts(6), kevCves: [], evidenceAt: now - 3_600_000, state: "open", firstSeenAt: now - 20 * SECURITY_DAY, lastSeenAt: now - 600_000 },
    { id: "f607182930415263", kind: "host", tier: 3, effort: "work", target: SECURITY_TARGETS.nas, action: "Schedule a kernel update and reboot for norco", why: "A newer kernel fixes four medium-severity flaws.", counts: counts(4), kevCves: [], evidenceAt: now - 3_600_000, state: "open", firstSeenAt: now - 15 * SECURITY_DAY, lastSeenAt: now - 600_000 }
  ];
}

function securityEngine(routeId, parameters = {}) {
  const now = Date.now();
  const computedAt = securityStale ? now - 3 * SECURITY_DAY : now - 120_000;
  const stale = securityStale;
  const items = securityItems(computedAt);
  switch (routeId) {
    case "health": return { ok: true, version: "0.4.2", lastCycleAt: computedAt, reason: stale ? "The last scan cycle did not finish." : "" };
    case "plan": return {
      computedAt,
      stale,
      posture: { version: 3, state: "scored", confirmed: 78, pessimistic: 61, incompleteReasons: [] },
      counts: { "fix-now": 2, "this-week": 2, routine: 2, waiting: 2 },
      byEffort: { quick: 3, work: 3 },
      items,
      truncated: false,
      waiting: [
        { id: "0a1b2c3d4e5f6071", target: SECURITY_TARGETS.files, counts: { findings: 5, flaws: 5, packages: 3, kev: 0, kevUnknown: 0, likely: 0, fixUnknown: 5 }, kevCves: [] },
        { id: "1b2c3d4e5f607182", target: SECURITY_TARGETS.dns, counts: { findings: 2, flaws: 2, packages: 2, kev: 0, kevUnknown: 0, likely: 0, fixUnknown: 2 }, kevCves: [] }
      ],
      sinceLastWeek: {
        new: [items[0]],
        escalated: [items[1]],
        resolved: [{ id: "9a8b7c6d5e4f3021", kind: "image", tier: 2, effort: "quick", target: SECURITY_TARGETS.nas, action: "Update the Wazuh agent", why: "Fixed.", resolvedAt: now - 2 * SECURITY_DAY, resolution: "fixed" }]
      },
      meta: { urgencyRules: "2", epssModelVersion: "v2025.03.14", sources: { findingsStale: stale, kevStale: false, epssStale: false, exposureStatus: "ok" } }
    };
    case "planItem": {
      const item = items.find((entry) => entry.id === parameters.id);
      if (!item) return null;
      return {
        item,
        findings: {
          items: [
            { source: "grype", assetKey: item.target.assetKey, assetName: item.target.assetName, container: item.target.container, cve: item.kevCves[0] || "CVE-2024-21626", pkg: { name: "libssl3", version: "3.0.11-1", type: "deb" }, severity: "high", cvss: 8.1, fixState: "fixed", fixedVersion: "3.0.13-1", kev: item.kevCves.length > 0, likely: false, exposure: "internet", urgent: item.tier === 1 },
            { source: "grype", assetKey: item.target.assetKey, assetName: item.target.assetName, container: item.target.container, cve: "CVE-2024-0727", pkg: { name: "openssl", version: "3.0.11-1", type: "deb" }, severity: "medium", cvss: 5.5, fixState: "fixed", fixedVersion: "3.0.13-1", kev: false, likely: false, exposure: "lan", urgent: false }
          ],
          page: 1,
          pageSize: 20,
          total: 2
        }
      };
    }
    case "holds": return {
      items: [
        { id: "h1", kind: "acceptance", assetKey: "lxc-dns", assetName: "DNS filter", checkId: "ssh-password-auth", reason: "Only reachable from the management VLAN.", expiresAt: now + 3 * SECURITY_DAY, expired: false, expiringSoon: true },
        { id: "h2", kind: "exclusion", assetKey: "vm-test", assetName: "Test VM", reason: "Scratch machine, rebuilt weekly.", expiresAt: null, expired: false, expiringSoon: false },
        { id: "h3", kind: "hold", assetKey: "vm-media", assetName: "Media server", product: "jellyfin", version: "10.9.11", reason: "Version 10.10 breaks a plugin.", expiresAt: now + 60 * SECURITY_DAY, expired: false, expiringSoon: false }
      ]
    };
    case "posture": return { version: 3, state: "scored", confirmed: 78, pessimistic: 61, incompleteReasons: [] };
    case "assets": return {
      items: Object.values(SECURITY_TARGETS).map((target, index) => ({
        assetKey: target.assetKey,
        name: target.assetName,
        class: index === 5 ? "host" : index === 1 ? "vm" : "lxc",
        counts: { ok: 12 - index, issue: index < 4 ? 2 : 1, unknown: index === 3 ? 2 : 0, not_applicable: 3, excluded: 0 }
      })),
      page: 1,
      pageSize: 50,
      total: 6
    };
    case "issues": return { items: [], page: 1, pageSize: 50, total: 0 };
    case "unknowns": return {
      items: [
        { assetKey: "lxc-db", assetName: "Database host", checkId: "ssh-password-auth", reason: "The agent has not reported a configuration scan in two days.", since: now - 2 * SECURITY_DAY, evaluatedAt: now - 3_600_000 },
        { assetKey: "lxc-db", assetName: "Database host", checkId: "disk-encryption", reason: "The engine cannot see this host's disks.", since: now - 9 * SECURITY_DAY, evaluatedAt: now - 3_600_000 }
      ],
      page: 1,
      pageSize: 50,
      total: 2
    };
    case "exposure": return {
      configured: true,
      status: "ok",
      collectedAt: computedAt,
      services: [
        { hostname: "watch.helmsman-demo.test", paths: [{ entry: "tunnel-via-caddy", reachable: true }], gate: "jwt", upstream: "10.77.0.10:8096", assetKey: "vm-media", assetName: "Media server", container: "jellyfin", listening: true, exposure: "internet", publicDns: true },
        { hostname: "files.helmsman-demo.test", paths: [{ entry: "forward", reachable: true }], gate: "none", upstream: "10.77.0.31:9200", assetKey: "lxc-files", assetName: "File sync", container: "opencloud", listening: true, exposure: "internet", publicDns: true },
        { hostname: "dns.helmsman-demo.test", paths: [{ entry: "tunnel-direct", reachable: false }], gate: "unknown", upstream: "10.77.0.40:3000", assetKey: "lxc-dns", assetName: "DNS filter", container: "adguard", listening: "unknown", exposure: "lan", publicDns: false }
      ],
      problems: [{ kind: "no-upstream", hostname: "old.helmsman-demo.test", reason: "No machine answers on the upstream address." }],
      sources: { caddy: "ok", cloudflare: "ok", router: "ok", inventory: "ok" },
      machines: [],
      router: { portForwards: 2, upnp: false, dmz: false, ipv6Inbound: false },
      declaredAddresses: []
    };
    case "images": return {
      configured: true,
      collection: { status: "ok", lastSuccessAt: computedAt },
      db: { built: "2026-11-29", status: "ok", stale: false, collectedAt: computedAt },
      hosts: [
        {
          assetKey: "vm-media",
          assetName: "Media server",
          listing: "ok",
          collectedAt: computedAt,
          images: [
            { container: "jellyfin", imageRef: "jellyfin/jellyfin:10.9.11", status: "scanned", scannedAt: computedAt, findings: 9, counts: { total: 9, critical: 1, high: 3, kev: 1, kevUnknown: 0 } },
            { container: "sonarr", imageRef: "lscr.io/linuxserver/sonarr:latest", status: "scanned", scannedAt: computedAt, findings: 0, counts: { total: 0, critical: 0, high: 0, kev: 0, kevUnknown: 0 } },
            { container: "custom-tool", imageRef: "registry.helmsman-demo.test/tools/custom:1", status: "skipped", reason: "The registry needs a login the scanner does not have." }
          ]
        }
      ]
    };
    case "asset": return securityAsset(parameters.key, now, computedAt);
    case "vulnerabilities": return securityVulnerabilities(parameters, items, computedAt);
    case "incidents": return securityIncidentList(parameters, now);
    case "incident": {
      const incident = securityIncidents(now).find((entry) => entry.id === parameters.id);
      return incident ? securityIncidentDetail(incident, now) : null;
    }
    case "detectionStatus": return securityDetectionStatus(now, computedAt);
    case "detectionEvents": return securityDetectionEvents(parameters, now);
    case "remediationOverview": return demoPatchingOverview(Date.now());
    default: return null;
  }
}

// Incidents, shaped like the engine's /api/v1/incidents. Ids are fixed so the
// demo is repeatable; times are relative to now.
const SECURITY_MINUTE = 60_000;
const SECURITY_HOUR = 3_600_000;
const incidentId = (n) => `5ec00000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const demoAsset = (target) => ({ assetKey: target.assetKey, assetName: target.assetName });

function securityIncidents(now) {
  const { db, media, files, proxy, dns, nas } = SECURITY_TARGETS;
  const base = { closedAt: null, closeReason: null, unknownReason: null };
  const entry = (at, kind, assetName, summary) => ({ at, kind, assetName, summary });
  const notified = (at, channel = "discord") => entry(at, "notify_sent", null, `notification sent (${channel})`);
  return [
    {
      ...base, id: incidentId(1), kind: "login_burst", title: "Many failed logins", assets: [demoAsset(db), demoAsset(media)],
      state: "open", ping: true, openedAt: now - 50 * SECURITY_MINUTE, lastEventAt: now - 4 * SECURITY_MINUTE, notification: "sent",
      timeline: [
        entry(now - 50 * SECURITY_MINUTE, "auth_fail", db.assetName, "failed login for admin"),
        entry(now - 49 * SECURITY_MINUTE, "auth_fail", db.assetName, "failed login for admin"),
        entry(now - 47 * SECURITY_MINUTE, "auth_fail", media.assetName, "failed login for deploy"),
        entry(now - 46 * SECURITY_MINUTE, "login_burst", db.assetName, "14 failed logins"),
        notified(now - 46 * SECURITY_MINUTE + 5_000),
        entry(now - 4 * SECURITY_MINUTE, "login_burst", media.assetName, "9 failed logins")
      ]
    },
    {
      ...base, id: incidentId(2), kind: "new_port", title: "New listening port", assets: [demoAsset(files)],
      state: "open", ping: false, openedAt: now - 3 * SECURITY_HOUR, lastEventAt: now - 3 * SECURITY_HOUR,
      unknownReason: "The engine has no baseline of this machine's ports yet, so it cannot tell whether this one is new.", notification: "none",
      timeline: [entry(now - 3 * SECURITY_HOUR, "new_port", files.assetName, "new listening ports")]
    },
    {
      ...base, id: incidentId(3), kind: "new_way_in", title: "New public way in", assets: [demoAsset(proxy)],
      state: "open", ping: true, openedAt: now - 9 * SECURITY_HOUR, lastEventAt: now - 9 * SECURITY_HOUR, notification: "sent",
      wayKey: "caddy:staging.helmsman-demo.test:/",
      timeline: [
        entry(now - 9 * SECURITY_HOUR, "new_way_in", proxy.assetName, "route caddy:staging.helmsman-demo.test:/"),
        notified(now - 9 * SECURITY_HOUR + 4_000)
      ]
    },
    {
      ...base, id: incidentId(4), kind: "new_port", title: "New listening port", assets: [demoAsset(dns)],
      state: "accepted", ping: true, openedAt: now - 2 * SECURITY_DAY, lastEventAt: now - 2 * SECURITY_DAY,
      closedAt: now - 2 * SECURITY_DAY + SECURITY_HOUR, closeReason: "accepted: testing a new service", notification: "sent",
      timeline: [entry(now - 2 * SECURITY_DAY, "new_port", dns.assetName, "new listening ports"), notified(now - 2 * SECURITY_DAY + 3_000)]
    },
    {
      ...base, id: incidentId(5), kind: "off_hours_login", title: "Login during quiet hours", assets: [demoAsset(nas)],
      state: "closed", ping: true, openedAt: now - 1 * SECURITY_DAY - 6 * SECURITY_HOUR, lastEventAt: now - 1 * SECURITY_DAY - 6 * SECURITY_HOUR,
      closedAt: now - 1 * SECURITY_DAY - 5 * SECURITY_HOUR, closeReason: "quiet", notification: "sent",
      timeline: [entry(now - 1 * SECURITY_DAY - 6 * SECURITY_HOUR, "off_hours_login", nas.assetName, "login for backup"), notified(now - 1 * SECURITY_DAY - 6 * SECURITY_HOUR + 3_000)]
    },
    {
      ...base, id: incidentId(6), kind: "dns_answers", title: "DNS not answering", assets: [demoAsset(dns)],
      state: "closed", ping: true, openedAt: now - 3 * SECURITY_DAY, lastEventAt: now - 3 * SECURITY_DAY + 20 * SECURITY_MINUTE,
      closedAt: now - 3 * SECURITY_DAY + 25 * SECURITY_MINUTE, closeReason: "cleared", notification: "sent",
      timeline: [entry(now - 3 * SECURITY_DAY, "dns_answers", dns.assetName, "DNS not answering"), notified(now - 3 * SECURITY_DAY + 3_000)]
    },
    {
      ...base, id: incidentId(7), kind: "new_way_in", title: "New public way in", assets: [demoAsset(proxy)],
      state: "closed", ping: true, openedAt: now - 4 * SECURITY_DAY, lastEventAt: now - 4 * SECURITY_DAY,
      closedAt: now - 3 * SECURITY_DAY - 12 * SECURITY_HOUR, closeReason: "route gone", notification: "failed", wayKey: "caddy:old.helmsman-demo.test:/",
      timeline: [entry(now - 4 * SECURITY_DAY, "new_way_in", proxy.assetName, "route caddy:old.helmsman-demo.test:/"), entry(now - 4 * SECURITY_DAY + 2_000, "notify_failed", null, "notification failed (discord)")]
    },
    {
      ...base, id: incidentId(8), kind: "success_after_failures", title: "Login succeeded after failures", assets: [demoAsset(db)],
      state: "closed", ping: true, openedAt: now - 5 * SECURITY_DAY, lastEventAt: now - 5 * SECURITY_DAY + 2 * SECURITY_MINUTE,
      closedAt: now - 5 * SECURITY_DAY + 2 * SECURITY_HOUR, closeReason: "confirmed by owner", notification: "sent",
      timeline: [
        entry(now - 5 * SECURITY_DAY, "auth_fail", db.assetName, "failed login for admin"),
        entry(now - 5 * SECURITY_DAY + 2 * SECURITY_MINUTE, "success_after_failures", db.assetName, "login for admin after 3 failures"),
        notified(now - 5 * SECURITY_DAY + 2 * SECURITY_MINUTE + 3_000)
      ]
    },
    {
      ...base, id: incidentId(9), kind: "rootkit", title: "Rootkit check warning", assets: [demoAsset(media)],
      state: "closed", ping: true, openedAt: now - 6 * SECURITY_DAY, lastEventAt: now - 6 * SECURITY_DAY,
      closedAt: now - 5 * SECURITY_DAY - 20 * SECURITY_HOUR, closeReason: "cleared", notification: "sent",
      timeline: [entry(now - 6 * SECURITY_DAY, "rootkit", media.assetName, "rootkit check warning"), notified(now - 6 * SECURITY_DAY + 3_000)]
    }
  ];
}

const pageOf = (items, parameters) => {
  const page = Math.max(1, Number.parseInt(parameters.page ?? "1", 10) || 1);
  const pageSize = Math.min(200, Math.max(1, Number.parseInt(parameters.pageSize ?? "50", 10) || 50));
  return { items: items.slice((page - 1) * pageSize, page * pageSize), page, pageSize, total: items.length };
};

const incidentSummary = ({ timeline, ...rest }) => rest;

function securityIncidentList(parameters, now) {
  const all = securityIncidents(now).filter((incident) => !parameters.state || incident.state === parameters.state);
  const page = pageOf(all, parameters);
  return { ...page, items: page.items.map(incidentSummary) };
}

function securityIncidentDetail(incident, now) {
  return { ...incident, timeline: [...incident.timeline].sort((a, b) => a.at - b.at) };
}

// The engine's `edge` (helmsman-security src/edge/cycle.mjs status()), with the
// same command strings the engine builds. Placeholder addresses only.
function demoWazuhUnblock(address) {
  return `cd /var/ossec && echo '{"version":1,"origin":{"name":"helmsec","module":"manual"},"command":"delete","parameters":{"extra_args":[],"alert":{"data":{"srcip":"${address}"}},"program":"active-response/bin/firewall-drop"}}' | active-response/bin/firewall-drop`;
}

function securityEdge(now, computedAt) {
  const { db, media, files, proxy, dns } = SECURITY_TARGETS;
  const on = (target) => ({ assetKey: target.assetKey, assetName: target.assetName, agentName: target.container || target.assetKey });
  const ready = (target, state = "ok", reason = "iptables installed") => ({ assetKey: target.assetKey, assetName: target.assetName, state, reason });
  const bans = [
    { value: "203.0.113.7", scenario: "crowdsecurity/http-probing", duration: "3h52m10.5s", unblockCommand: "cscli decisions delete --ip 203.0.113.7" },
    { value: "198.51.100.23", scenario: "crowdsecurity/http-bad-user-agent", duration: "45m3s", unblockCommand: "cscli decisions delete --ip 198.51.100.23" },
    { value: "198.51.100.0/24", scenario: "crowdsecurity/http-probing", duration: "2h", unblockCommand: null }
  ];
  const crowdsec = edgeUnknown
    ? { state: "unknown", reason: "no recent CrowdSec read", lastOkAt: now - 40 * SECURITY_MINUTE, assetName: proxy.assetName, activeBans: [], activeCount: null, lastTwoDays: 37, byScenario: [{ scenario: "crowdsecurity/http-probing", count: 37 }], communityCount: null }
    : { state: "ok", reason: "read ok", lastOkAt: now - 2 * SECURITY_MINUTE, assetName: proxy.assetName, activeBans: bans, activeCount: 8, lastTwoDays: 41, byScenario: [{ scenario: "crowdsecurity/http-probing", count: 30 }, { scenario: "crowdsecurity/http-bad-user-agent", count: 11 }], communityCount: 15040 };
  return {
    crowdsec,
    allowlist: { state: "ok", reason: "matches", missing: [], extra: [], checkedAt: computedAt },
    readiness: [ready(db), ready(media), ready(files), ready(proxy, "excluded", "doesn't apply blocks (by choice)"), ready(dns, "issue", "can't apply blocks (iptables not installed)")],
    readinessCheckedAt: computedAt,
    activeBlocks: [
      { source: "10.20.0.77", tier: "everywhere", machines: [on(db), on(files), on(media)], requestedAt: now - 20 * SECURITY_MINUTE, expiresAt: now + 40 * SECURITY_MINUTE, unblockCommand: demoWazuhUnblock("10.20.0.77") },
      { source: "10.20.0.31", tier: "local", machines: [on(files)], requestedAt: now - 75 * SECURITY_MINUTE, expiresAt: null, unblockCommand: demoWazuhUnblock("10.20.0.31") }
    ]
  };
}

function securityDetectionStatus(now, computedAt) {
  const ok = (name, reason = "reading normally") => ({ name, state: "ok", reason, lastOkAt: computedAt });
  return {
    edge: securityEdge(now, computedAt),
    sources: [
      edgeUnknown ? { name: "alerts", state: "unknown", reason: "no successful read for 50 min", lastOkAt: now - 50 * SECURITY_MINUTE } : ok("alerts"),
      ok("dns"),
      ok("cloudflare"),
      { name: "caddy", state: "unknown", reason: "no successful read for 95 min: the proxy's admin address did not answer", lastOkAt: now - 95 * SECURITY_MINUTE }
    ],
    probes: [
      { name: "dns.answers", state: "ok", reason: "passing", lastOkAt: computedAt },
      { name: "dns.blocking", state: "ok", reason: "passing", lastOkAt: computedAt }
    ],
    wireguard: {
      state: "ok",
      reason: null,
      peers: [{ key: "k3Qp9xA1", lastHandshakeAgoS: 42 }, { key: "Zr7mT0cV", lastHandshakeAgoS: 118 }],
      lastOkAt: computedAt
    },
    router: { state: "unknown", reason: "the router can't be read" },
    routerVpn: { state: "unknown", reason: "the router's own WireGuard can't be read" },
    notify: {
      homeAssistant: { configured: false, lastOkAt: null, lastError: null },
      discord: { configured: true, lastOkAt: now - 46 * SECURITY_MINUTE, lastError: null }
    }
  };
}

function securityDetectionEvents(parameters, now) {
  const { db, media, proxy, nas } = SECURITY_TARGETS;
  const dayOf = (at) => new Date(at).toISOString().slice(0, 10);
  const event = (n, ago, kind, target, summary) => ({ id: `de700000-0000-4000-8000-${String(n).padStart(12, "0")}`, at: now - ago, kind, assetKey: target.assetKey, assetName: target.assetName, summary });
  const all = [
    event(1, 20 * SECURITY_MINUTE, "auth_success", db, "login for deploy"),
    event(2, 2 * SECURITY_HOUR, "auth_fail", media, "failed login for admin"),
    { at: now - 3 * SECURITY_HOUR, kind: "file_change", assetKey: nas.assetKey, assetName: nas.assetName, day: dayOf(now - 3 * SECURITY_HOUR), count: 37 },
    event(3, 7 * SECURITY_HOUR, "auth_success", proxy, "login for backup"),
    { at: now - SECURITY_DAY - 2 * SECURITY_HOUR, kind: "file_change", assetKey: db.assetKey, assetName: db.assetName, day: dayOf(now - SECURITY_DAY - 2 * SECURITY_HOUR), count: 12 },
    event(4, 2 * SECURITY_DAY, "auth_fail", db, "failed login for admin"),
    event(5, 6 * SECURITY_DAY, "port_change", media, "new listening ports")
  ];
  const days = Math.min(7, Math.max(1, Number.parseInt(parameters.days ?? "7", 10) || 7));
  return pageOf(all.filter(({ at }) => at >= now - days * SECURITY_DAY), parameters);
}

// One machine's detail, shaped like the engine's /api/v1/assets/{key}.
const SECURITY_ASSET_CHECKS = Object.freeze({
  "lxc-proxy": [["tls-certificate-expiry", "ok", "The certificate is valid for 61 more days."], ["image-age", "issue", "The Caddy image is 94 days old and has a known exploited flaw."], ["ssh-password-auth", "ok", "Password sign-in is off."]],
  "vm-media": [["os-support", "issue", "The image's base system is past its end of support."], ["ssh-password-auth", "ok", "Password sign-in is off."], ["firewall", "unknown", "The agent couldn't read the firewall rules."]],
  "lxc-files": [["image-age", "issue", "OpenCloud is two patch releases behind."], ["ssh-password-auth", "ok", "Password sign-in is off."]],
  "lxc-db": [["ssh-password-auth", "issue", "SSH accepts passwords from the whole network."], ["disk-encryption", "unknown", "The engine cannot see this host's disks."], ["auto-updates", "ok", "Unattended security updates are on."], ["firewall", "ok", "Only the app subnet can reach port 5432."]],
  "lxc-dns": [["package-updates", "issue", "Six routine package updates are waiting."], ["ssh-password-auth", "ok", "Password sign-in is off."]],
  "host-norco": [["kernel-version", "issue", "A newer kernel fixes four medium-severity flaws."], ["smart-health", "ok", "All disks pass SMART checks."], ["ipmi-exposure", "unknown", "The BMC's network can't be reached from the engine."]]
});

function securityAsset(key, now, computedAt) {
  const target = Object.values(SECURITY_TARGETS).find((candidate) => candidate.assetKey === key);
  if (!target) return null;
  const assetClass = key.startsWith("host-") ? "host" : key.startsWith("vm-") ? "vm" : "lxc";
  return {
    asset: {
      assetKey: key,
      class: assetClass,
      name: target.assetName,
      sources: {
        pve: { node: "norco", vmid: 100 + Object.keys(SECURITY_ASSET_CHECKS).indexOf(key), type: assetClass === "host" ? "node" : assetClass },
        wazuh: { id: String(Object.keys(SECURITY_ASSET_CHECKS).indexOf(key) + 1).padStart(3, "0") },
        ...(target.container ? { docker: { name: target.container } } : {}),
        network: { ip: `10.77.0.${30 + Object.keys(SECURITY_ASSET_CHECKS).indexOf(key)}` }
      },
      lastSeenAt: now - 300_000
    },
    checks: SECURITY_ASSET_CHECKS[key].map(([checkId, state, reason]) => ({
      assetKey: key,
      assetName: target.assetName,
      assetClass,
      checkId,
      state,
      reason,
      roaming: false,
      evaluatedAt: computedAt,
      lastOkAt: state === "ok" ? computedAt : now - 4 * SECURITY_DAY,
      stateSince: state === "ok" ? now - 30 * SECURITY_DAY : now - 4 * SECURITY_DAY
    })),
    software: [
      { name: "openssl", version: "3.0.11-1" },
      { name: "openssh-server", version: "1:9.2p1-2+deb12u3" },
      { name: "linux-image-amd64", version: "6.1.0-26" }
    ],
    softwareTruncated: false,
    softwareCollectedAt: computedAt,
    softwareStale: false,
    ports: {
      items: [
        { protocol: "tcp", localIp: "0.0.0.0", localPort: 22, process: "sshd", pid: 412 },
        ...(key === "lxc-db" ? [{ protocol: "tcp", localIp: "0.0.0.0", localPort: 5432, process: "postgres", pid: 977 }] : [])
      ],
      collectedAt: computedAt,
      stale: false
    },
    containers: {
      items: target.container
        ? [{ name: target.container, image: `${target.container}:latest`, imageId: `sha256:${"0".repeat(63)}1`, state: "running", status: "Up 6 days", ports: [] }]
        : [],
      collectedAt: computedAt,
      stale: false
    }
  };
}

// The vulnerabilities route, filtered by asset like the engine's.
function securityVulnerabilities(parameters, items, computedAt) {
  const limit = Number(parameters.limit ?? 50);
  const offset = Number(parameters.offset ?? 0);
  const all = items
    .filter((item) => item.kind !== "check" && (!parameters.asset || item.target.assetKey === parameters.asset))
    .flatMap((item) => [
      { source: "grype", assetKey: item.target.assetKey, assetName: item.target.assetName, container: item.target.container, cve: item.kevCves[0] || "CVE-2024-21626", pkg: { name: "libssl3", version: "3.0.11-1", type: "deb" }, severity: "high", cvss: 8.1, fixState: "fix-available-not-applied", fixedVersion: "3.0.13-1", kev: item.kevCves.length > 0, likely: item.tier === 1, exposure: "internet", detectedAt: computedAt },
      { source: "grype", assetKey: item.target.assetKey, assetName: item.target.assetName, container: item.target.container, cve: "CVE-2024-0727", pkg: { name: "openssl", version: "3.0.11-1", type: "deb" }, severity: "medium", cvss: 5.5, fixState: "no-fix-exists", kev: false, likely: false, exposure: "lan", detectedAt: computedAt }
    ])
    .filter((finding) => (!parameters.severity || finding.severity === parameters.severity)
      && (!parameters.kev || String(finding.kev) === parameters.kev)
      && (!parameters.fix || finding.fixState === parameters.fix));
  return { items: all.slice(offset, offset + limit), total: all.length, limit, offset, exposureStatus: "ok", findingsStale: false, kevStale: false, epssStale: false, threatDataStale: false };
}

// ------------------------------------------------------------ patching --
//
// A stand-in for the engine's patching (engine PR #44): the overview Helmsman
// reads with the read token, and the patch routes it calls with the patch
// key. Jobs step forward one state per job read, so the demo can watch a
// patch run. Machine names are placeholders.

const PATCH_STATES = ["confirmed", "snapshotting", "upgrading", "verifying", "done"];
const PATCH_MINUTES = 15;
const patching = { stopped: false, jobs: new Map(), patched: new Map(), sequence: 0 };

function setPatchStopped(value = true) {
  patching.stopped = Boolean(value);
}

function resetPatching(stopped = false) {
  patching.stopped = stopped;
  patching.jobs.clear();
  patching.patched.clear();
  patching.sequence = 0;
}

const DEMO_PATCH_MACHINES = Object.freeze([
  { vmid: 110, machine: "media-server", source: "wazuh", tier: "Fix now", count: 14, security: 4 },
  { vmid: 152, machine: "file-sync", source: "wazuh", tier: "Fix this week", count: 6, security: 2 },
  { vmid: 104, machine: "db-host", source: "apt", tier: "From apt", count: 3, security: 0 },
  { vmid: 102, machine: "dns-filter", source: "apt", tier: "From apt", count: 2, security: 0, nothing: "Only held packages have updates." }
]);

function demoPatchJobs() {
  return [...patching.jobs.values()];
}

function demoRunningJob() {
  return demoPatchJobs().find((job) => job.outcome === null && job.state !== "previewed") || null;
}

function demoPatchingOverview(now) {
  const running = demoRunningJob();
  const waiting = DEMO_PATCH_MACHINES
    .filter((machine) => !patching.patched.has(machine.vmid))
    .map((machine) => ({
      vmid: machine.vmid,
      machine: machine.machine,
      source: machine.source,
      tier: machine.tier,
      apt: { count: machine.count, security: machine.security, checkedAt: now - 2 * 3_600_000, listsAt: now - 2 * 3_600_000, listsOld: false },
      justPatchedAt: null,
      nothingToPatch: Boolean(machine.nothing),
      nothingReason: machine.nothing ?? null
    }));
  const recent = [
    ...demoPatchJobs().filter((job) => job.confirmedAt !== null).map((job) => ({
      id: job.id, vmid: job.vmid, machine: job.machine, outcome: job.outcome, state: job.state,
      createdAt: job.createdAt, confirmedAt: job.confirmedAt, endedAt: job.endedAt, packageCount: job.count, origin: "helmsman"
    })).reverse(),
    { id: "0000000000a1", vmid: 120, machine: "home-hub", outcome: "rolled_back", state: "verifying", createdAt: now - 3 * 3_600_000, confirmedAt: now - 3 * 3_600_000 + 60_000, endedAt: now - 2 * 3_600_000, packageCount: 6, origin: "admin" },
    { id: "0000000000a2", vmid: 105, machine: "web-proxy", outcome: "done", state: "done", createdAt: now - 26 * 3_600_000, confirmedAt: now - 26 * 3_600_000 + 60_000, endedAt: now - 25 * 3_600_000, packageCount: 3, origin: "helmsman" }
  ].slice(0, 10);
  const actionable = waiting.filter((row) => !row.nothingToPatch);
  const fixNow = actionable.filter((row) => row.tier === "Fix now").length;
  const needsYou = [];
  if (patching.stopped) needsYou.push({ kind: "stop", text: "Emergency stop is on", detail: "Set on the engine. Only the admin page can turn it off." });
  if (running) needsYou.push({ kind: "running", text: `Patching ${running.machine}` });
  needsYou.push({ kind: "failed", vmid: 120, text: "Patch failed on home-hub, rolled back", at: now - 2 * 3_600_000 });
  if (actionable.length) needsYou.push({ kind: "waiting", text: `${actionable.length} ${actionable.length === 1 ? "machine has" : "machines have"} updates waiting${fixNow ? ` (${fixNow} Fix now)` : ""}`, count: actionable.length, fixNow });
  return {
    needsYou,
    enabled: true,
    stop: { any: patching.stopped, engine: patching.stopped, norco: false },
    running: running ? { id: running.id, vmid: running.vmid, machine: running.machine, state: running.state } : null,
    waiting,
    noResults: [],
    wazuhTrouble: null,
    aptCheck: { enabled: true, running: false, lastAt: now - 2 * 3_600_000, failing: 0, runnerTooOld: false },
    recent,
    patchFromHelmsman: true,
    adminUrl: "https://security.helmsman-demo.test"
  };
}

function demoPatchRefusal(error, reason) {
  const failure = new SecurityError(409, "PATCH_REFUSED", reason);
  failure.refusal = { error, reason };
  return failure;
}

function demoJobSummary(job) {
  return {
    id: job.id, vmid: job.vmid, machine: job.machine, state: job.state, outcome: job.outcome,
    createdAt: job.createdAt, confirmedAt: job.confirmedAt, endedAt: job.endedAt, interrupted: false,
    packageCount: job.count, mayReboot: true, origin: "helmsman"
  };
}

function demoPreviewView(job, machine) {
  const update = [
    { pkg: "openssl", from: "3.0.15-1~deb12u1", to: "3.0.17-1~deb12u2", origin: "Debian-Security" },
    { pkg: "libssl3", from: "3.0.15-1~deb12u1", to: "3.0.17-1~deb12u2", origin: "Debian-Security" },
    { pkg: "libc6", from: "2.36-9+deb12u9", to: "2.36-9+deb12u10", origin: "Debian" },
    { pkg: "curl", from: "7.88.1-10+deb12u8", to: "7.88.1-10+deb12u12", origin: "Debian-Security" },
    { pkg: "tzdata", from: "2024b-0+deb12u1", to: "2025b-0+deb12u1", origin: "Debian" },
    { pkg: "systemd", from: "252.33-1~deb12u1", to: "252.38-1~deb12u1", origin: "Debian" }
  ].concat(Array.from({ length: Math.max(0, machine.count - 6) }, (_, index) => ({ pkg: `libdemo${index + 1}`, from: "1.0-1", to: "1.0-2", origin: "Debian" })))
    .slice(0, machine.count);
  return {
    machine: machine.machine, vmid: machine.vmid, type: "lxc", tier: machine.tier, address: null,
    ok: true,
    preflight: [
      { step: 1, label: "Emergency stop is off", state: "ok", reason: null },
      { step: 3, label: "The machine is running and not busy", state: "ok", reason: null },
      { step: 6, label: "The machine is on both allow lists", state: "ok", reason: null },
      { step: 7, label: "A clean snapshot can be taken", state: "ok", reason: null }
    ],
    offerRemovePrevious: false,
    snapshotOk: true,
    jobId: job.id,
    hash: job.hash,
    createdAt: job.createdAt,
    expiresAt: job.createdAt + PATCH_MINUTES * 60_000,
    count: update.length,
    packages: { update, newInstall: [], remove: [], keptBack: ["wazuh-agent"], foreign: [] },
    mayReboot: true,
    dependsOn: null,
    unreachableWarning: null,
    unreachableBecause: [],
    noRestartContainers: [],
    noRestartContainersKnown: true,
    rollbackWarning: "If this is rolled back, anything this machine saved since the patch started is lost."
  };
}

function demoPatch(action, input, now) {
  if (action === "preview") {
    if (patching.stopped) throw demoPatchRefusal("stopped", "The emergency stop is on, so nothing can be patched.");
    if (demoRunningJob()) throw demoPatchRefusal("busy", "A patch is already running.");
    const machine = DEMO_PATCH_MACHINES.find((entry) => entry.vmid === input.vmid);
    if (!machine) throw demoPatchRefusal("not_allowed", "This machine is not in the list of machines to patch.");
    if (machine.nothing) throw demoPatchRefusal("nothing_to_patch", machine.nothing);
    patching.sequence += 1;
    const id = createHash("sha256").update(`demo-job-${patching.sequence}`).digest("hex").slice(0, 12);
    const job = { id, vmid: machine.vmid, machine: machine.machine, state: "previewed", outcome: null, createdAt: now, confirmedAt: null, endedAt: null, count: machine.count, hash: createHash("sha256").update(`demo-list-${id}`).digest("hex") };
    patching.jobs.set(id, job);
    return { job: demoJobSummary(job), view: demoPreviewView(job, machine) };
  }
  const job = patching.jobs.get(input.jobId);
  if (action === "stop") {
    patching.stopped = true;
    return { stop: { engine: true, norco: false, any: true } };
  }
  if (!job) throw demoPatchRefusal("not_found", "No such preview.");
  if (action === "confirm") {
    if (job.state !== "previewed" || job.outcome !== null) throw demoPatchRefusal("bad_state", "That can't be done to this job now.");
    if (now > job.createdAt + PATCH_MINUTES * 60_000) throw demoPatchRefusal("expired", "This preview is too old. Make a new one.");
    if (input.hash !== job.hash) throw demoPatchRefusal("hash", "The list of updates is not the one that was previewed. Make a new preview.");
    if (patching.stopped) throw demoPatchRefusal("stopped", "The emergency stop is on, so nothing can be patched.");
    job.state = "confirmed";
    job.confirmedAt = now;
    return { job: demoJobSummary(job) };
  }
  if (action === "cancel") {
    if (job.state !== "previewed" || job.outcome !== null) throw demoPatchRefusal("bad_state", "That can't be done to this job now.");
    job.outcome = "cancelled";
    job.endedAt = now;
    return { job: demoJobSummary(job) };
  }
  // job: one step forward per read while it runs.
  if (job.outcome === null && job.state !== "previewed") {
    const next = PATCH_STATES[PATCH_STATES.indexOf(job.state) + 1];
    if (next) job.state = next;
    if (job.state === "done") {
      job.outcome = "done";
      job.endedAt = now;
      patching.patched.set(job.vmid, now);
    }
  }
  const running = job.outcome === null && job.state !== "previewed"
    ? { id: job.id, vmid: job.vmid, machine: job.machine, state: job.state, confirmedAt: job.confirmedAt, steps: [], healthUntil: null, healthLeftMs: null }
    : null;
  return { job: demoJobSummary(job), running };
}

async function dispatchSecurityPatch({ action, input, patchKey }) {
  const request = authorizePatchAction(action, input);
  if (securityDown) {
    throw Object.assign(new Error("The demo security engine is not answering."), { status: 502, code: "UNREACHABLE" });
  }
  if (!Buffer.isBuffer(patchKey) && typeof patchKey !== "string") {
    throw new SecurityError(502, "PATCH_KEY_REFUSED", "The security engine refused the saved patch key.");
  }
  return normalizePatchResponse(request.action, demoPatch(request.action, request.body ?? input, Date.now()));
}

async function dispatchSecurity({ routeId, parameters }) {
  authorizeSecurityRoute(routeId, "GET", parameters);
  if (securityDown) {
    throw Object.assign(new Error("The demo security engine is not answering."), { status: 502, code: "UNREACHABLE" });
  }
  const body = securityEngine(routeId, parameters);
  if (!body) {
    throw Object.assign(new Error("The demo security engine has no data for that route."), {
      status: 502,
      code: "UPSTREAM_ERROR",
      upstreamStatus: 404
    });
  }
  return normalizeSecurityResponse(routeId, body);
}

// ------------------------------------------------------ agent upstreams --
//
// A scripted stand-in for a local model, and a stand-in Home Assistant. The
// fake model follows the OpenAI chat format with tool calls, so the agent's
// real conversation loop, tools, proposals and notifications all run. Its
// answers are templates, not intelligence.

const DEMO_MODEL = "demo-model";
const DEMO_HA_TOKEN = "demo-home-assistant-token";
const DEMO_NOTIFY_SERVICE = "mobile_app_demo_phone";
const notifications = [];

function modelReply(content) {
  return { choices: [{ index: 0, message: { role: "assistant", content }, finish_reason: "stop" }], usage: { prompt_tokens: 0, completion_tokens: 0 } };
}

function modelCall(messages, name, args) {
  const count = messages.filter((message) => message.role === "tool").length;
  return {
    choices: [{
      index: 0,
      message: {
        role: "assistant",
        content: "",
        tool_calls: [{ id: `call_${count + 1}`, type: "function", function: { name, arguments: JSON.stringify(args) } }]
      },
      finish_reason: "tool_calls"
    }]
  };
}

function fakeModel(body) {
  const messages = Array.isArray(body?.messages) ? body.messages : [];
  const tools = new Set((body?.tools || []).map((tool) => tool.function?.name));
  const prompt = [...messages].reverse().find((message) => message.role === "user" && !message.content.startsWith("Answer now"))?.content || "";
  const called = messages.filter((message) => message.tool_calls).flatMap((message) => message.tool_calls.map((call) => call.function.name));
  const results = messages.filter((message) => message.role === "tool").map((message) => message.content);
  const firstLines = (text, count) => String(text || "").split("\n").filter(Boolean).slice(0, count).join(" ");

  const incident = /^A problem (?:just started|got worse) \(([^)]+)\)\.\nOpen incidents:\n- [^/]+ \/ ([^:]+): ([a-z_]+)( [A-Z_]+)?/u.exec(prompt);
  if (incident) {
    const [, name, capability, state, code = ""] = incident;
    const id = name.trim().toLowerCase();
    if (tools.has("list_workloads") && !called.includes("list_workloads")) return modelCall(messages, "list_workloads", { filter: id });
    const containerLine = results.find((text) => text.includes(`container ${id} `)) || "";
    const stopped = /: (exited|created)/u.test(containerLine);
    if (stopped && tools.has("propose_action") && !called.includes("propose_action")) {
      return modelCall(messages, "propose_action", { target: `container:${id}`, action: "start", reason: `${name.trim()} is down and its container is stopped.` });
    }
    return modelReply(`${name.trim()} is failing its ${capability.trim()} check (${state}${code}).${stopped ? ` Its container is stopped, which explains it. Next step: start the ${id} container and watch the next check.` : " Its container is running, so check the service's own logs next."}`);
  }
  if (prompt.startsWith("Write the owner's daily summary")) {
    const overview = prompt.split("Current overview:\n")[1] || "";
    return modelReply(`Good morning. ${firstLines(overview.split("\n").slice(1).join("\n"), 3)}`);
  }
  if (tools.has("overview") && !called.includes("overview")) return modelCall(messages, "overview", {});
  return modelReply(`${firstLines(results.at(-1), 4)} (This demo answers with a scripted stand-in for a local model.)`);
}

function json(status, value) {
  const bytes = value === undefined ? 0 : Buffer.byteLength(JSON.stringify(value));
  return { status, json: status >= 200 && status < 300 ? value ?? null : null, bytes };
}

async function dispatchAgent({ targetResolution, method, path: requestPath, body, bearerToken }) {
  const host = targetResolution?.target?.hostname;
  if (host === "ai.helmsman-demo.test") {
    if (method === "GET" && requestPath === "/v1/models") return json(200, { object: "list", data: [{ id: DEMO_MODEL }, { id: "qwen2.5:3b" }] });
    // Ollama's own list, for the size and quantization the Model dropdown shows.
    if (method === "GET" && requestPath === "/api/tags") {
      return json(200, { models: [
        { name: `${DEMO_MODEL}:latest`, size: 2_497_293_918, details: { quantization_level: "Q4_K_M" } },
        { name: "qwen2.5:3b", size: 1_929_912_432, details: { quantization_level: "Q4_K_M" } }
      ] });
    }
    if (method === "POST" && requestPath === "/v1/chat/completions") {
      if (body?.model !== DEMO_MODEL && body?.model !== "qwen2.5:3b") return json(404, {});
      return json(200, fakeModel(body));
    }
    return json(404, {});
  }
  if (host === "ha.helmsman-demo.test") {
    if (bearerToken !== DEMO_HA_TOKEN) return json(401, {});
    if (method === "GET" && requestPath === "/api/") return json(200, { message: "API running." });
    if (method === "POST" && requestPath === `/api/services/notify/${DEMO_NOTIFY_SERVICE}`) {
      notifications.push({ at: new Date().toISOString(), title: body?.title, message: body?.message });
      if (notifications.length > 100) notifications.shift();
      if (process.env.HELMSMAN_DEMO_VERBOSE || demoPrintNotifications) {
        process.stdout.write(`\n  [phone] ${body?.title}\n          ${String(body?.message || "").replace(/\n/gu, "\n          ")}\n`);
      }
      return json(200, []);
    }
    if (method === "POST" && requestPath.startsWith("/api/services/notify/")) return json(400, {});
    return json(404, {});
  }
  throw Object.assign(new Error("Not part of the demo."), { code: "UPSTREAM_UNREACHABLE", status: 502 });
}

let demoPrintNotifications = false;

// ---------------------------------------------------------------- faults --
//
// `breakService("sonarr")` makes Sonarr's API fail and stops its container,
// so the agent has something to notice. Starting the container again (by a
// rule, an approved proposal or the Portainer button) fixes it.

const faults = new Set();
const stalledQueues = new Set();

// The first download in Radarr's or Sonarr's queue reports "stalled with no
// connections", as a torrent without seeds does.
function stallDownload(service = "sonarr") {
  if (!["sonarr", "radarr"].includes(service)) throw new Error("The demo can stall a sonarr or radarr download.");
  stalledQueues.add(service);
}

function breakService(name) {
  if (!["sonarr", "radarr"].includes(name)) throw new Error("The demo can break sonarr or radarr.");
  faults.add(name);
  const container = CONTAINERS.find((entry) => entry.Names[0] === `/${name}`);
  if (container) {
    container.State = "exited";
    container.Status = "Exited (137) Less than a second ago";
  }
}

// Docker health check failing while the container keeps running; a restart
// clears it, as it would for a real container that recovers.
function makeUnhealthy(name) {
  const container = CONTAINERS.find((entry) => entry.Names[0] === `/${name}`);
  if (!container) throw new Error(`The demo has no container called ${name}.`);
  container.State = "running";
  container.Status = "Up 2 hours (unhealthy)";
}

function repairContainer(container) {
  container.State = "running";
  container.Status = "Up Less than a second";
  faults.delete(container.Names[0].slice(1));
}

async function lookup(hostname) {
  const address = HOSTS[String(hostname).toLowerCase()];
  if (!address) throw Object.assign(new Error(`${hostname} is not part of the demo`), { code: "ENOTFOUND" });
  return [{ address, family: 4 }];
}

// --------------------------------------------------------------- setup API --

function apiRequest(context, pathname, method = "GET", payload = undefined, auth = null) {
  const body = payload === undefined ? null : Buffer.from(JSON.stringify(payload), "utf8");
  return new Promise((resolve, reject) => {
    const outgoing = http.request({
      hostname: "127.0.0.1",
      port: context.port,
      path: pathname,
      method,
      headers: {
        Host: `127.0.0.1:${context.port}`,
        Origin: context.origin,
        ...(auth?.cookie ? { Cookie: auth.cookie } : {}),
        ...(auth?.csrf ? { "X-Helmsman-CSRF": auth.csrf } : {}),
        ...(body ? { "Content-Type": "application/json", "Content-Length": String(body.length) } : {})
      }
    }, (response) => {
      const chunks = [];
      response.on("data", (chunk) => chunks.push(chunk));
      response.on("end", () => {
        const text = Buffer.concat(chunks).toString("utf8");
        let json = null;
        try { json = text ? JSON.parse(text) : null; } catch { json = null; }
        resolve({ status: response.statusCode, headers: response.headers, json });
      });
    });
    outgoing.on("error", reject);
    outgoing.end(body || undefined);
  });
}

async function expectOk(promise, label) {
  const response = await promise;
  if (response.status < 200 || response.status >= 300) {
    throw new Error(`${label} failed with HTTP ${response.status}: ${JSON.stringify(response.json)}`);
  }
  return response;
}

function cookieFrom(response) {
  const header = response.headers["set-cookie"];
  return (Array.isArray(header) ? header[0] : String(header || "")).split(";", 1)[0];
}

const MEDIA_CONNECTIONS = [
  ["jellyfin", "http://jellyfin.helmsman-demo.test:8096", "token", "demo-jellyfin-api-key"],
  ["seerr", "http://seerr.helmsman-demo.test:5055", "apiKey", "demo-seerr-api-key"],
  ["radarr", "http://radarr.helmsman-demo.test:7878", "apiKey", "demo-radarr-api-key"],
  ["sonarr", "http://sonarr.helmsman-demo.test:8989", "apiKey", "demo-sonarr-api-key"],
  ["prowlarr", "http://prowlarr.helmsman-demo.test:9696", "apiKey", "demo-prowlarr-api-key"],
  ["bazarr", "http://bazarr.helmsman-demo.test:6767", "apiKey", "demo-bazarr-api-key"],
  ["qbittorrent", "http://qbittorrent.helmsman-demo.test:8080", "apiKey", "qbt_demo000000000000000000000000"]
];

function demoNetworkMap() {
  const zone = (id, title, row, order) => ({ id, title, row, order });
  const item = (id, name, kind, zoneId, col, row, extra = {}) => ({ id, name, kind, zone: zoneId, col, row, ...extra });
  return {
    zones: [
      zone("internet", "Internet", 0, 0),
      zone("edge", "Network edge", 1, 0),
      zone("servers", "Proxmox cluster", 2, 0),
      zone("apps", "Media services", 2, 1)
    ],
    items: [
      item("isp", "ISP", "internet", "internet", 0, 0, { state: "online" }),
      item("router", "Router", "router", "edge", 0, 0, { address: "10.77.0.1", state: "online" }),
      item("switch", "Core switch", "switch", "edge", 1, 0, { address: "10.77.0.2", state: "online" }),
      item("ap", "Access point", "access-point", "edge", 2, 0, { state: "online" }),
      item("pve-1", "pve-1", "host", "servers", 0, 0, { address: "10.77.0.4", source: { type: "node", name: "pve-1" } }),
      item("pve-2", "pve-2", "host", "servers", 1, 0, { address: "10.77.0.5", source: { type: "node", name: "pve-2" } }),
      item("media-vm", "media", "vm", "servers", 0, 1, { source: { type: "guest", vmid: 100 } }),
      item("nvr", "nvr", "lxc", "servers", 1, 1, { source: { type: "guest", vmid: 201 } }),
      item("jellyfin", "Jellyfin", "service", "apps", 0, 0, { source: { type: "service", id: "jellyfin" } }),
      item("radarr", "Radarr", "service", "apps", 1, 0, { source: { type: "service", id: "radarr" } }),
      item("sonarr", "Sonarr", "service", "apps", 2, 0, { source: { type: "service", id: "sonarr" } }),
      item("qbit", "qBittorrent", "service", "apps", 0, 1, { source: { type: "service", id: "qbittorrent" } })
    ],
    links: [
      { id: "isp-router", from: "isp", to: "router", kind: "wan", label: "1 Gbps" },
      { id: "router-switch", from: "router", to: "switch", kind: "wired" },
      { id: "switch-ap", from: "switch", to: "ap", kind: "wired" },
      { id: "switch-pve-1", from: "switch", to: "pve-1", kind: "wired" },
      { id: "switch-pve-2", from: "switch", to: "pve-2", kind: "wired" },
      { id: "pve-1-media", from: "pve-1", to: "media-vm", kind: "wired" },
      { id: "pve-2-nvr", from: "pve-2", to: "nvr", kind: "wired" },
      { id: "media-jellyfin", from: "media-vm", to: "jellyfin", kind: "flow" },
      { id: "media-radarr", from: "media-vm", to: "radarr", kind: "flow" },
      { id: "media-sonarr", from: "media-vm", to: "sonarr", kind: "flow" },
      { id: "media-qbit", from: "media-vm", to: "qbit", kind: "flow" }
    ]
  };
}

async function configure(context) {
  const claim = await expectOk(apiRequest(context, "/api/v2/setup/claim", "POST", {
    setupToken: context.broker.setupToken,
    deviceName: "Demo setup",
    origin: context.origin,
    allowedCidrs: [DEMO_SUBNET],
    allowPublicHttps: false
  }), "Setup claim");
  const auth = { cookie: cookieFrom(claim), csrf: claim.json.csrfToken };

  for (const [service, url, authMode, credential] of MEDIA_CONNECTIONS) {
    await expectOk(apiRequest(context, `/api/v2/services/${service}`, "PUT", {
      url,
      authMode,
      credential,
      clearCredential: false,
      monitoringEnabled: true
    }, auth), `Saving the ${service} connection`);
  }

  const enrolled = await expectOk(apiRequest(context, "/api/v2/auth/jellyfin/enroll", "POST", {
    username: DEMO_USERNAME,
    password: DEMO_PASSWORD,
    deviceName: "Demo setup",
    origin: context.origin
  }, auth), "Jellyfin owner enrollment");
  const owner = { cookie: cookieFrom(enrolled), csrf: enrolled.json.csrfToken || auth.csrf };

  await expectOk(apiRequest(context, "/api/v2/infrastructure/targets", "POST", {
    type: "proxmox",
    displayName: "Demo cluster",
    url: "https://pve.helmsman-demo.test:8006",
    enabled: true,
    monitoringEnabled: true,
    monitoringIntervalSeconds: 60,
    tlsMode: "system",
    certificateFingerprint: "",
    credentials: { tokenId: "helmsman@pve!demo", tokenSecret: randomUUID() }
  }, owner), "Adding the Proxmox environment");

  await expectOk(apiRequest(context, "/api/v2/infrastructure/services", "POST", {
    type: "portainer",
    displayName: "Demo Portainer",
    url: "https://portainer.helmsman-demo.test:9443",
    enabled: true,
    monitoringEnabled: true,
    tlsMode: "system",
    certificateFingerprint: "",
    credentials: { accessToken: "ptr_demo_access_token" }
  }, owner), "Adding Portainer");

  await expectOk(apiRequest(context, "/api/v2/infrastructure/services", "POST", {
    type: "security",
    displayName: "Demo security engine",
    url: "https://security.helmsman-demo.test:8443",
    enabled: true,
    monitoringEnabled: true,
    authMode: "bearer",
    tlsMode: "pinned",
    certificateFingerprint: DEMO_SECURITY_PIN,
    credentials: { token: "hs_demo_read_only_token" }
  }, owner), "Adding the security engine");
  const securityEngine = await expectOk(apiRequest(context, "/api/v2/infrastructure/services", "GET", undefined, owner), "Listing services");
  const engineId = securityEngine.json?.services?.find((service) => service.type === "security")?.id;
  await expectOk(apiRequest(context, `/api/v2/infrastructure/services/${engineId}/patch-key`, "PUT", {
    patchKey: "hs_demo_patch_key"
  }, owner), "Saving the demo patch key");

  const manual = await expectOk(apiRequest(context, "/api/v2/manual", "GET", undefined, owner), "Reading the manual");
  await expectOk(apiRequest(context, "/api/v2/manual", "PUT", {
    markdown: MANUAL_TEMPLATE,
    revision: manual.json?.manual?.revision ?? null
  }, owner), "Saving the sample manual");

  const map = await expectOk(apiRequest(context, "/api/v2/network-map", "GET", undefined, owner), "Reading the network map");
  await expectOk(apiRequest(context, "/api/v2/network-map", "PUT", {
    map: demoNetworkMap(),
    revision: map.json?.networkMap?.revision ?? null
  }, owner), "Saving the sample network map");

  await expectOk(apiRequest(context, "/api/v2/agent/ai", "PUT", {
    url: "http://ai.helmsman-demo.test:11434",
    model: DEMO_MODEL,
    contextTokens: 4096,
    timeoutSeconds: 30
  }, owner), "Connecting the demo model");
  await expectOk(apiRequest(context, "/api/v2/agent/notify", "PUT", {
    url: "http://ha.helmsman-demo.test:8123",
    service: DEMO_NOTIFY_SERVICE,
    token: DEMO_HA_TOKEN
  }, owner), "Connecting the demo Home Assistant");
  const portainerServer = (await expectOk(apiRequest(context, "/api/v2/infrastructure/services", "GET", undefined, owner), "Reading Portainer"))
    .json.services.find((service) => service.type === "portainer");
  const proxmoxEnvironment = (await expectOk(apiRequest(context, "/api/v2/infrastructure/targets", "GET", undefined, owner), "Reading Proxmox"))
    .json.targets.find((target) => target.type === "proxmox");
  await seedLaunchpad(context, owner, portainerServer.id, proxmoxEnvironment.id);
  await expectOk(apiRequest(context, "/api/v2/agent/rules", "PUT", {
    rules: [{
      id: "restart-sonarr",
      enabled: true,
      when: { service: "sonarr", minutes: 1 },
      then: { kind: "container", serviceId: portainerServer.id, containerName: "sonarr", operation: "restart" },
      cooldownMinutes: 30,
      maxPerDay: 3
    }]
  }, owner), "Adding the sample agent rule");
  await expectOk(apiRequest(context, "/api/v2/agent/settings", "PUT", {
    enabled: true,
    timeZone: "America/New_York",
    autonomy: context.autonomy !== false
  }, owner), "Turning the agent on");

  await expectOk(apiRequest(context, "/api/v2/operations/refresh", "POST", {}, owner), "First monitoring cycle");
  // The setup browser session is not needed once everything is saved.
  await apiRequest(context, "/api/v2/session", "DELETE", {}, owner).catch(() => {});
}

// A sample launchpad through the same operations the editor sends: managed
// containers and guests beside services Helmsman doesn't manage, and one of
// every tile type.
async function seedLaunchpad(context, owner, portainerId, proxmoxId) {
  let revision = (await expectOk(apiRequest(context, "/api/v2/launchpad", "GET", undefined, owner), "Reading the launchpad")).json.revision;
  const apply = async (op, label) => {
    revision = (await expectOk(apiRequest(context, "/api/v2/launchpad/ops", "POST", { revision, op }, owner), label)).json.revision;
  };
  const container = (name) => ({ kind: "container", service: portainerId, environment: 1, name });
  const tiles = [
    ["media", { id: "jellyfin-app", type: "link", title: "Jellyfin", url: "https://jellyfin.helmsman-demo.test", managed: container("jellyfin"), icon: "dashboard-icons:jellyfin", layout: { desktop: { x: 0, y: 0, w: 3, h: 1 } } }],
    ["media", { id: "sonarr-app", type: "link", title: "Sonarr", url: "https://sonarr.helmsman-demo.test", managed: container("sonarr"), icon: "dashboard-icons:sonarr", layout: { desktop: { x: 3, y: 0, w: 3, h: 1 } } }],
    ["media", { id: "bazarr-app", type: "link", title: "Bazarr", url: "https://bazarr.helmsman-demo.test", managed: container("bazarr"), icon: "dashboard-icons:bazarr", layout: { desktop: { x: 6, y: 0, w: 3, h: 1 } } }],
    ["media", { id: "find", type: "search", title: "Find a tile", engine: "tiles", layout: { desktop: { x: 9, y: 0, w: 3, h: 1 } } }],
    ["infrastructure", { id: "media-vm", type: "link", title: "Media VM", url: "https://pve.helmsman-demo.test:8006", managed: { kind: "workload", environment: proxmoxId, vmid: 100 }, layout: { desktop: { x: 0, y: 0, w: 3, h: 1 } } }],
    ["infrastructure", { id: "router", type: "link", title: "Router", url: "http://192.168.50.1", style: { accent: "#9aa0ff" }, layout: { desktop: { x: 3, y: 0, w: 3, h: 1 } } }],
    ["infrastructure", { id: "network", type: "folder", title: "Network pages", links: [{ title: "Switch", url: "http://192.168.50.2" }, { title: "Access point", url: "http://192.168.50.3" }], layout: { desktop: { x: 6, y: 0, w: 3, h: 1 } } }],
    ["infrastructure", { id: "ups-note", type: "note", title: "Reminder", markdown: "**Replace the UPS battery** before winter.\n\n- Check the fans\n- Clean the dust filters", layout: { desktop: { x: 9, y: 0, w: 3, h: 1 } } }],
    ["infrastructure", { id: "web", type: "search", title: "Search the web", engine: "https://duckduckgo.com/?q={query}", layout: { desktop: { x: 0, y: 1, w: 6, h: 1 } } }],
    ["infrastructure", { id: "status-page", type: "iframe", title: "Status page", url: "https://status.helmsman-demo.test", layout: { desktop: { x: 6, y: 1, w: 6, h: 2 } } }]
  ];
  for (const [groupId, tile] of tiles) await apply({ op: "addTile", pageId: "home", groupId, tile }, `Adding the ${tile.title} launchpad tile`);
}

// Reads every Security page view once while the engine answers, so Helmsman
// holds last good data for each, then takes the engine down. The parameters
// match the browser's own requests (src/ui/security.js), so they share keys.
async function takeSecurityDown(broker) {
  const reads = [
    ["plan", {}],
    ["holds", {}],
    ["assets", { page: "1", pageSize: "200" }],
    ["exposure", {}],
    ["images", {}],
    ["unknowns", { page: "1", pageSize: "200" }],
    ["incidents", { state: "open", page: "1", pageSize: "200" }],
    ["detectionStatus", {}],
    ["detectionEvents", { days: "7", page: "1", pageSize: "200" }],
    ["remediationOverview", {}]
  ];
  for (const [routeId, parameters] of reads) {
    const result = await broker.controlPlane.readSecurityRoute(routeId, parameters);
    if (result.available !== true) throw new Error(`The demo security engine did not answer ${routeId} before going down.`);
  }
  setSecurityDown(true);
}

// -------------------------------------------------------------------- main --

/**
 * Starts the demo and returns once it is configured. Used by `npm run demo`
 * and by tests/demo.test.mjs, which keeps the demo working as the API changes.
 */
export async function startDemo(options = {}) {
  const port = options.port ?? 4180;
  setSecurityStale(options.staleSecurity === true);
  setSecurityDown(false);
  setEdgeUnknown(options.edgeUnknown === true);
  resetPatching(options.patchStopped === true);
  let dataDir;
  let temporary = false;
  if (options.data) {
    dataDir = path.resolve(options.data);
    await mkdir(dataDir, { recursive: true, mode: 0o700 });
  } else {
    dataDir = await mkdtemp(path.join(os.tmpdir(), "helmsman-demo-"));
    temporary = true;
  }

  const broker = await createBroker({
    dataDir,
    rootDir: PROJECT_ROOT,
    lookup,
    dispatchUpstream,
    dispatchMediaAction,
    dispatchProxmox,
    dispatchPortainer,
    dispatchSecurity,
    dispatchSecurityPatch,
    dispatchAgent,
    ...(options.monitorIntervalMs ? { monitorIntervalMs: options.monitorIntervalMs } : {}),
    // With the engine down, every read goes to it, so the last good data is
    // shown under the outage banner at once rather than after the cache TTL.
    ...(options.securityDown === true ? { securityCacheTtlMs: 0 } : {}),
    log: (message) => {
      if (process.env.HELMSMAN_DEMO_VERBOSE) process.stdout.write(`${message}\n`);
    }
  });
  const server = createHttpServer(broker.handler);
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, "127.0.0.1", resolve);
  });
  const actualPort = server.address().port;
  const context = { broker, port: actualPort, origin: `http://127.0.0.1:${actualPort}`, autonomy: options.autonomy };

  let stopped = null;
  const stop = () => {
    stopped ??= (async () => {
      broker.beginShutdown();
      await new Promise((resolve) => server.close(resolve));
      await broker.drain();
      if (temporary) await rm(dataDir, { recursive: true, force: true });
    })();
    return stopped;
  };

  try {
    if (broker.setupToken) await configure(context);
    if (options.securityDown === true) await takeSecurityDown(broker);
  } catch (error) {
    await stop();
    throw error;
  }
  return {
    ...context,
    dataDir,
    temporary,
    username: DEMO_USERNAME,
    password: DEMO_PASSWORD,
    stop,
    breakService,
    makeUnhealthy,
    stallDownload,
    setSecurityStale,
    setSecurityDown,
    setPatchStopped,
    failIndexer,
    recoverIndexer,
    demoIndexerSecret: DEMO_INDEXER_SECRET,
    notifications,
    printNotifications(value = true) { demoPrintNotifications = value; }
  };
}

async function main() {
  const options = parseArguments(process.argv.slice(2));
  // Like the real server, keep recent output for Logs → Server output.
  (await import("../server/diagnostics.mjs")).installOutputCapture();
  if (options.help) {
    process.stdout.write([
      "Usage: npm run demo -- [--port 4180] [--data DIR] [--outage] [--stale-security] [--security-down] [--edge-unknown] [--patch-stopped]",
      "",
      "Runs Helmsman against built-in fake services on http://127.0.0.1:PORT.",
      `Sign in with ${DEMO_USERNAME} / ${DEMO_PASSWORD}.`,
      "Without --data, a temporary data directory is created and removed on exit.",
      "--outage stops Sonarr a minute after start so you can watch the agent react.",
      "--stale-security makes the demo security engine report an old, stale plan.",
      "--security-down makes the demo security engine unreachable after Helmsman has read it once,",
      "  so the Security page shows its last good data under the outage banner.",
      "--edge-unknown makes the demo engine lose CrowdSec and its Wazuh alert reader,",
      "  so the edge card shows stored history and its out-of-date notes.",
      "--patch-stopped starts with the emergency stop on, so Patching shows its red banner.",
      ""
    ].join("\n"));
    return;
  }
  const demo = await startDemo(options);
  demo.printNotifications(true);
  if (options.outage) {
    setTimeout(() => {
      demo.breakService("sonarr");
      process.stdout.write("\n  Demo: Sonarr has been stopped. Watch for the agent's notifications.\n");
    }, 60_000).unref();
  }
  const shutdown = async () => {
    await demo.stop();
    process.exit(0);
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
  process.stdout.write([
    "",
    "Helmsman demo is running with built-in fake services.",
    "",
    `  Open      ${demo.origin}`,
    `  Sign in   ${demo.username} / ${demo.password}`,
    `  Data      ${demo.dataDir}${demo.temporary ? " (removed on exit)" : ""}`,
    "",
    "Press Ctrl+C to stop.",
    ""
  ].join("\n"));
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  main().catch((error) => {
    process.stderr.write(`Helmsman demo could not start: ${error.message}\n`);
    process.exit(1);
  });
}
