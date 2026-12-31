#!/usr/bin/env node
// 只读收集角色成就指标（EVLA-29）：读 _local/gameStore/gamestore.sqlite，不写库、不启服务。
// 用法：node achievement-metrics.mjs --data-root <EveJS 根目录> --character-id <id>
// 缺表/缺列静默按 0 处理；ISK 与单笔成交为窗口/当前快照近似。
import fs from "node:fs"
import path from "node:path"
import process from "node:process"

function arg(name, fallback = "") {
  const index = process.argv.indexOf(name)
  return index >= 0 && process.argv[index + 1] !== undefined ? process.argv[index + 1] : fallback
}

function num(value) {
  const result = Number(value)
  return Number.isFinite(result) ? result : 0
}

function hasTable(db, table) {
  try {
    return Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(table))
  } catch {
    return false
  }
}

function cols(db, table) {
  try {
    return new Set(db.prepare(`PRAGMA table_info(${table})`).all().map((row) => String(row.name)))
  } catch {
    return new Set()
  }
}

async function main() {
  const root = arg("--data-root", process.cwd())
  const characterId = arg("--character-id", "")
  if (!/^\d+$/.test(characterId)) {
    process.stdout.write(JSON.stringify({ ok: false, reason: "characterId 不合法" }))
    return
  }
  const dbPath = path.join(root, "_local", "gameStore", "gamestore.sqlite")
  const stats = {
    kills: 0,
    npcKills: 0,
    playerKills: 0,
    podKills: 0,
    gateJumps: 0,
    uniqueSystemsVisited: 0,
    uniqueWormholeSystemsVisited: 0,
    manufacturingJobs: 0,
    iskBalance: 0,
    maxMarketOrderAmount: 0,
    corpContribution: 0,
    cloneRevives: 0,
    shipTypes: [],
  }
  let characterName = ""
  if (!fs.existsSync(dbPath)) {
    process.stdout.write(JSON.stringify({ ok: true, characterId, characterName, stats }))
    return
  }
  let DatabaseSync
  try {
    ;({ DatabaseSync } = await import("node:sqlite"))
  } catch (error) {
    process.stdout.write(JSON.stringify({ ok: false, reason: `node:sqlite 不可用：${error.message}` }))
    return
  }
  const db = new DatabaseSync(dbPath, { readOnly: true })
  const id = Number(characterId)
  try {
    if (hasTable(db, "character_records") && cols(db, "character_records").has("character_name")) {
      try {
        const row = db
          .prepare("SELECT character_name FROM character_records WHERE legacy_key = CAST(? AS TEXT)")
          .get(String(id))
        characterName = typeof row?.character_name === "string" ? row.character_name : ""
      } catch {}
    }
    if (
      hasTable(db, "killmail_records") &&
      hasTable(db, "killmail_records_attackers") &&
      cols(db, "killmail_records_attackers").has("character_id")
    ) {
      try {
        const base = `FROM killmail_records r JOIN killmail_records_attackers a ON a.parent_id = r.row_id WHERE a.character_id = ?`
        stats.kills = num(db.prepare(`SELECT COUNT(DISTINCT r.kill_id) AS c ${base}`).get(id)?.c)
        stats.npcKills = num(
          db.prepare(`SELECT COUNT(DISTINCT r.kill_id) AS c ${base} AND r.victim_character_id IS NULL`).get(id)?.c
        )
        stats.playerKills = num(
          db
            .prepare(
              `SELECT COUNT(DISTINCT r.kill_id) AS c ${base} AND r.victim_character_id IS NOT NULL AND COALESCE(r.victim_ship_type_id, 0) NOT IN (670, 33328)`
            )
            .get(id)?.c
        )
        stats.podKills = num(
          db
            .prepare(
              `SELECT COUNT(DISTINCT r.kill_id) AS c ${base} AND r.victim_character_id IS NOT NULL AND r.victim_ship_type_id IN (670, 33328)`
            )
            .get(id)?.c
        )
      } catch {}
      try {
        stats.cloneRevives = num(
          db
            .prepare(
              "SELECT COUNT(*) AS c FROM killmail_records WHERE victim_character_id = ? AND victim_ship_type_id IN (670, 33328)"
            )
            .get(id)?.c
        )
      } catch {}
    }
    if (hasTable(db, "map_character_visits") && hasTable(db, "map_visited_characters")) {
      try {
        const key = `visitsByCharacterID${String.fromCharCode(31)}${id}`
        const visitCols = cols(db, "map_character_visits")
        const row = db
          .prepare(
            `SELECT COALESCE(SUM(v.visit_count), 0) AS total,
                    COALESCE(SUM(CASE WHEN v.visit_count > 0 THEN 1 ELSE 0 END), 0) AS uniqueSystems
             FROM map_character_visits v JOIN map_visited_characters c ON c.row_id = v.parent_id
             WHERE c.legacy_key = ?`
          )
          .get(key)
        stats.gateJumps = num(row?.total)
        stats.uniqueSystemsVisited = num(row?.uniqueSystems)
        if (visitCols.has("solar_system_id")) {
          stats.uniqueWormholeSystemsVisited = num(
            db
              .prepare(
                `SELECT COALESCE(SUM(CASE WHEN v.visit_count > 0 AND v.solar_system_id >= 31000000 THEN 1 ELSE 0 END), 0) AS c
                 FROM map_character_visits v JOIN map_visited_characters c ON c.row_id = v.parent_id
                 WHERE c.legacy_key = ?`
              )
              .get(key)?.c
          )
        }
      } catch {}
    }
    if (hasTable(db, "industry_jobs")) {
      try {
        stats.manufacturingJobs = num(
          db
            .prepare(
              "SELECT COUNT(*) AS c FROM industry_jobs WHERE installer_id = ? AND activity_id = 1 AND status_code IN (100, 101)"
            )
            .get(id)?.c
        )
      } catch {}
    }
    if (hasTable(db, "character_wallets")) {
      try {
        stats.iskBalance = num(
          db.prepare("SELECT balance_cents / 100.0 AS balance FROM character_wallets WHERE character_id = ?").get(id)
            ?.balance
        )
      } catch {}
    }
    if (hasTable(db, "character_market_transactions") && hasTable(db, "character_wallets")) {
      try {
        stats.maxMarketOrderAmount = num(
          db
            .prepare(
              `SELECT MAX(t.quantity * t.unit_price) AS max_trade
               FROM character_market_transactions t
               JOIN character_wallets w ON w.row_id = t.parent_id
               WHERE w.character_id = ? AND (t.buyer_id = ? OR t.seller_id = ?)`
            )
            .get(id, id, id)?.max_trade
        )
      } catch {}
    }
    if (hasTable(db, "corporation_goals") && hasTable(db, "corporation_goal_contributors")) {
      try {
        stats.corpContribution = num(
          db
            .prepare(
              `SELECT COALESCE(SUM(gc.progress), 0) AS total
               FROM corporation_goal_contributors gc
               JOIN corporation_goals g ON g.row_id = gc.parent_id
               WHERE gc.character_id = ? AND COALESCE(g.deleted_unix_ms, 0) <= 0`
            )
            .get(id)?.total
        )
      } catch {}
    }
    if (hasTable(db, "inventory_items")) {
      try {
        const rows = db
          .prepare(
            `SELECT type_id, COUNT(*) AS count FROM inventory_items
             WHERE owner_id = ? AND category_id = 6 GROUP BY type_id ORDER BY count DESC`
          )
          .all(id)
        const names = loadItemNames(root)
        stats.shipTypes = rows.map((row) => ({
          typeID: num(row.type_id),
          name: names[String(row.type_id)] ?? "",
          count: num(row.count),
        }))
      } catch {}
    }
    process.stdout.write(JSON.stringify({ ok: true, characterId, characterName, stats }))
  } finally {
    db.close()
  }
}

function loadItemNames(root) {
  try {
    const file = path.join(root, "_local", "gameStore", "data", "itemTypes", "data.json")
    const raw = JSON.parse(fs.readFileSync(file, "utf8"))
    const names = {}
    for (const type of raw.types ?? []) {
      if (typeof type.name === "string") names[String(type.typeID)] = type.name
    }
    return names
  } catch {
    return {}
  }
}

main().catch((error) => {
  process.stderr.write(`achievement-metrics: ${error.message}\n`)
  process.exitCode = 1
})
