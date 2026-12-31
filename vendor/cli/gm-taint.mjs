#!/usr/bin/env node
// GM 痕迹只读判定（路线 A）：读 _local/gameStore/gamestore.sqlite，不写库、不启服务。
// 用法：node gm-taint.mjs --data-root <EveJS 根目录> --character-id <id>
// 输出：{ok:true, characterId, verdict:"tainted"|"clean_observed", hits:[...], affected:[...]}
import fs from "node:fs"
import path from "node:path"
import process from "node:process"

function arg(name, fallback = "") {
  const index = process.argv.indexOf(name)
  return index >= 0 && process.argv[index + 1] !== undefined ? process.argv[index + 1] : fallback
}

const REQUIRED = {
  character_wallet_journal: ["row_id", "parent_id", "transaction_id", "transaction_filetime", "description", "amount_cents", "balance_cents"],
  character_wallets: ["row_id", "character_id"],
  character_plex_transactions: ["row_id", "parent_id", "transaction_id", "transaction_filetime", "reason", "amount_units", "balance_units"],
  inventory_mutation_receipts: ["row_id", "receipt_key", "state", "operation", "completed_unix_ms", "command_fingerprint_json", "receipt_metadata_json"],
}

function columnsOf(db, table) {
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
    process.stdout.write(JSON.stringify({ ok: false, supported: false, reason: "characterId 不合法" }))
    return
  }
  const dbPath = path.join(root, "_local", "gameStore", "gamestore.sqlite")
  if (!fs.existsSync(dbPath)) {
    process.stdout.write(JSON.stringify({ ok: true, characterId, verdict: "clean_observed", hits: [], affected: [] }))
    return
  }
  let DatabaseSync
  try {
    ;({ DatabaseSync } = await import("node:sqlite"))
  } catch (error) {
    process.stdout.write(JSON.stringify({ ok: false, supported: false, reason: `node:sqlite 不可用：${error.message}` }))
    return
  }
  const db = new DatabaseSync(dbPath, { readOnly: true })
  try {
    for (const [table, required] of Object.entries(REQUIRED)) {
      const cols = columnsOf(db, table)
      if (cols.size === 0) {
        process.stdout.write(JSON.stringify({ ok: false, supported: false, reason: `缺少表 ${table}` }))
        return
      }
      for (const col of required) {
        if (!cols.has(col)) {
          process.stdout.write(JSON.stringify({ ok: false, supported: false, reason: `表 ${table} 缺少列 ${col}` }))
          return
        }
      }
    }
    const id = Number(characterId)
    const hits = []
    const iskRows = db
      .prepare(
        `SELECT cw.character_id, j.row_id, j.transaction_id, j.transaction_filetime, j.description, j.amount_cents, j.balance_cents
         FROM character_wallet_journal j
         JOIN character_wallets cw ON cw.row_id = j.parent_id
         WHERE cw.character_id = ?
           AND (j.description LIKE 'Admin /addisk by %' OR j.description LIKE 'Admin /setisk by %')
         ORDER BY j.row_id DESC`
      )
      .all(id)
    for (const row of iskRows) {
      hits.push({
        kind: "isk",
        source: "character_wallet_journal",
        rowId: row.row_id,
        atFiletime: Number(row.transaction_filetime),
        text: row.description,
        amountCents: Number(row.amount_cents),
      })
    }
    const plexRows = db
      .prepare(
        `SELECT cw.character_id, p.row_id, p.transaction_id, p.transaction_filetime, p.reason, p.amount_units, p.balance_units
         FROM character_plex_transactions p
         JOIN character_wallets cw ON cw.row_id = p.parent_id
         WHERE cw.character_id = ?
           AND (p.reason LIKE 'Admin /addplex by %' OR p.reason LIKE 'Admin /setplex by %')
         ORDER BY p.row_id DESC`
      )
      .all(id)
    for (const row of plexRows) {
      hits.push({
        kind: "plex",
        source: "character_plex_transactions",
        rowId: row.row_id,
        atFiletime: Number(row.transaction_filetime),
        text: row.reason,
        amountUnits: Number(row.amount_units),
      })
    }
    const spawnRows = db
      .prepare(
        `SELECT r.row_id, r.receipt_key, r.completed_unix_ms,
                COALESCE(
                  json_extract(r.command_fingerprint_json, '$.actorID'),
                  json_extract(r.receipt_metadata_json, '$.nativeSpawnCompletion.marker.actorID')
                ) AS actor_id,
                json_extract(r.receipt_metadata_json, '$.nativeSpawnCompletion.command') AS command,
                json_extract(r.receipt_metadata_json, '$.nativeSpawnCompletion.typeName') AS type_name
         FROM inventory_mutation_receipts r
         WHERE r.operation = 'commit-native-spawn'
           AND r.state = 'completed'
           AND COALESCE(
                 json_extract(r.command_fingerprint_json, '$.actorID'),
                 json_extract(r.receipt_metadata_json, '$.nativeSpawnCompletion.marker.actorID')
               ) = ?
         ORDER BY r.completed_unix_ms DESC`
      )
      .all(id)
    for (const row of spawnRows) {
      hits.push({
        kind: "spawn",
        source: "inventory_mutation_receipts",
        rowId: row.row_id,
        atMs: Number(row.completed_unix_ms),
        command: row.command ?? "",
        typeName: row.type_name ?? "",
      })
    }
    const affected = new Set()
    for (const hit of hits) {
      if (hit.kind === "isk") {
        affected.add("isk")
        affected.add("market")
      } else if (hit.kind === "plex") {
        affected.add("plex")
        affected.add("isk")
        affected.add("market")
      } else if (hit.kind === "spawn") {
        affected.add("ship_collection")
        affected.add("board_ship")
      }
    }
    process.stdout.write(
      JSON.stringify({
        ok: true,
        characterId: String(characterId),
        verdict: hits.length > 0 ? "tainted" : "clean_observed",
        hits,
        affected: [...affected],
      })
    )
  } finally {
    db.close()
  }
}

main().catch((error) => {
  process.stderr.write(`gm-taint: ${error.message}\n`)
  process.exitCode = 1
})
