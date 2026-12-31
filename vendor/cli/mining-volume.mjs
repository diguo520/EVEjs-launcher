#!/usr/bin/env node
// 只读挖矿账本，按体积（m³）汇总每个角色的累计采矿量。
// 用法：node mining-volume.mjs --data-root <EveJS 根目录> [--character-id <id>]
// 输出：{"ok":true,"volumes":{"140000004":123456}}
// 账本：<root>/_local/gameStore/gamestore.sqlite 的 mining_ledger_events（保留 90 天）
// 体积表：同目录的 item-volumes.json（{typeID: volume}），缺失时回退读取
//         <root>/_local/gameStore/data/itemTypes/data.json。
import fs from "node:fs"
import path from "node:path"
import process from "node:process"
import { fileURLToPath } from "node:url"

const HERE = path.dirname(fileURLToPath(import.meta.url))
const FILETIME_EPOCH_OFFSET_MS = 11644473600000
const RETENTION_DAYS = 90

function arg(name, fallback = "") {
  const index = process.argv.indexOf(name)
  return index >= 0 && process.argv[index + 1] !== undefined ? process.argv[index + 1] : fallback
}

function loadVolumes(root) {
  const candidates = [
    path.join(HERE, "item-volumes.json"),
    path.join(root, "_local", "gameStore", "data", "itemTypes", "data.json"),
  ]
  for (const file of candidates) {
    try {
      const raw = JSON.parse(fs.readFileSync(file, "utf8"))
      if (Array.isArray(raw?.types)) {
        const map = {}
        for (const type of raw.types) {
          if (typeof type.volume === "number" && type.volume > 0) map[String(type.typeID)] = type.volume
        }
        return map
      }
      if (raw && typeof raw === "object") return raw
    } catch {
      /* 试下一份 */
    }
  }
  return {}
}

async function main() {
  const root = arg("--data-root", process.cwd())
  const onlyCharacter = arg("--character-id", "")
  const dbPath = path.join(root, "_local", "gameStore", "gamestore.sqlite")
  if (!fs.existsSync(dbPath)) {
    process.stdout.write(JSON.stringify({ ok: true, volumes: {} }))
    return
  }
  const volumes = loadVolumes(root)
  const cutoff = BigInt(Math.floor(Date.now() - RETENTION_DAYS * 24 * 60 * 60 * 1000 + FILETIME_EPOCH_OFFSET_MS)) * 10000n
  let DatabaseSync
  try {
    ;({ DatabaseSync } = await import("node:sqlite"))
  } catch (error) {
    process.stdout.write(JSON.stringify({ ok: false, reason: `node:sqlite 不可用：${error.message}` }))
    return
  }
  const db = new DatabaseSync(dbPath, { readOnly: true })
  try {
    const sql = onlyCharacter
      ? "SELECT character_id, type_id, quantity FROM mining_ledger_events WHERE event_filetime >= ? AND character_id = ?"
      : "SELECT character_id, type_id, quantity FROM mining_ledger_events WHERE event_filetime >= ?"
    const rows = db
      .prepare(sql)
      .all(cutoff, ...(onlyCharacter ? [Number(onlyCharacter)] : []))
    const result = {}
    for (const row of rows) {
      const volume = volumes[String(row.type_id)]
      if (!volume) continue
      const cubic = Math.max(0, Number(row.quantity) || 0) * volume
      const key = String(row.character_id)
      result[key] = (result[key] || 0) + cubic
    }
    process.stdout.write(JSON.stringify({ ok: true, volumes: result }))
  } finally {
    db.close()
  }
}

main().catch((error) => {
  process.stderr.write(`mining-volume: ${error.message}\n`)
  process.exitCode = 1
})
