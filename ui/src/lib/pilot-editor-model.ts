/**
 * 角色资产编辑器的纯逻辑。
 *
 * 真值和保存校验都在服务端 Config Editor core；这里只维护界面工作副本，规则与
 * `tools/ConfigEditor/app/ui/js/views/pilotModel.js` 对齐：技能点由技能等级重算，
 * 物品按 itemID 存表，删除舰船会连同货舱内容一起删除。
 */

export const MAX_WALLET = 10_000_000_000_000
const SKILL_POINTS_BY_LEVEL = [0, 250, 1415, 8000, 45255, 256000]
const CATEGORY_SHIP = 6
const FLAG_HANGAR = 4
const FLAG_CARGO = 5
const FLAG_SPACE = 0

export interface PilotSummary {
  characterId: string
  characterName: string
  accountId: number | string | null
  accountName: string
  banned: boolean
  isGM: boolean
  corporationName: string
  stationName: string
  solarSystemName: string
  shipName: string
  shipTypeID: number | null
  balance: number
  plexBalance: number
  aurBalance: number
  skillPoints: number
  securityStatus: number
  itemCount: number
  shipCount: number
  skillCount: number
  warningMessages: string[]
  [key: string]: unknown
}

export interface PilotAccount {
  id?: number | string
  isGM?: boolean
  banned?: boolean
  role?: string
  [key: string]: unknown
}

export interface PilotCharacter {
  accountId?: number | string
  characterName?: string
  balance?: number
  plexBalance?: number
  aurBalance?: number
  skillPoints?: number
  securityStatus?: number
  daysLeft?: number
  description?: string
  shipID?: number | string
  shipName?: string
  stationID?: number | string
  solarSystemID?: number | string
  [key: string]: unknown
}

export interface PilotSkill {
  itemID?: number
  typeID?: number
  ownerID?: number
  locationID?: number
  flagID?: number
  categoryID?: number
  groupID?: number | null
  groupName?: string
  itemName?: string
  published?: boolean
  skillRank?: number
  skillLevel?: number
  trainedSkillLevel?: number
  effectiveSkillLevel?: number
  skillPoints?: number
  trainedSkillPoints?: number
  inTraining?: boolean
  [key: string]: unknown
}

export interface PilotItem {
  itemID: number
  typeID?: number | null
  ownerID?: number
  locationID?: number | string
  flagID?: number
  quantity?: number
  stacksize?: number
  singleton?: number
  groupID?: number | null
  categoryID?: number | null
  itemName?: string
  shipName?: string
  shipID?: number
  shipTypeID?: number
  spaceState?: Record<string, unknown> | null
  conditionState?: Record<string, unknown>
  [key: string]: unknown
}

export interface PilotDetail {
  summary: PilotSummary
  originalAccountKey: string
  accountName: string
  account: PilotAccount
  characterId: string
  character: PilotCharacter
  skills: Record<string, PilotSkill>
  items: Record<string, PilotItem>
  skillsList: PilotOwnedSkill[]
  itemsList: PilotOwnedItem[]
  /** 服务端类型 ID → 当前语言下的类型名；只用于显示，不进入保存载荷 */
  localizedTypes?: Record<string, { name: string; groupName: string }>
  references: {
    corporationName?: string
    stationName?: string
    solarSystemName?: string
    shipName?: string
  }
  warningMessages?: string[]
  nextItemIdSeed: number
}

export interface PilotOwnedSkill {
  skillKey: string
  typeID: number
  itemName: string
  groupName: string
  groupID: number | null
  skillRank: number
  skillLevel: number
  skillPoints: number
}

export interface PilotOwnedItem {
  itemKey: string
  typeID: number | null
  itemName: string
  typeName: string
  quantity: number | null
  stacksize: number | null
  categoryID: number | null
  groupID: number | null
  locationLabel: string
}

export interface PilotSkillCatalogEntry {
  skillKey: string
  typeID: number
  itemName: string
  displayName?: string
  groupName: string
  displayGroupName?: string
  groupID: number | null
  skillRank: number
  published?: boolean
}

export interface PilotShipCatalogEntry {
  typeID: number
  name: string
  displayName?: string
  groupName: string
  displayGroupName?: string
  groupID: number | null
  categoryID: number
  mass: number
  volume: number
  capacity: number
  radius: number
  published?: boolean
}

export interface PilotTypeSearchEntry {
  typeID: number
  name: string
  /** 当前界面语言下的显示名；保存时仍使用 name 作为权威英文名 */
  displayName?: string
  groupName: string
  displayGroupName?: string
  groupID: number | null
  categoryID?: number | null
  mass?: number
  volume?: number
  capacity?: number
  radius?: number
  portionSize?: number
}

export interface PilotCatalog {
  skills: PilotSkillCatalogEntry[]
  ships: PilotShipCatalogEntry[]
}

export interface PilotDraftData {
  characterId: string
  originalAccountKey: string
  accountName: string
  account: PilotAccount
  character: PilotCharacter
  skills: Record<string, PilotSkill>
  items: Record<string, PilotItem>
  localizedTypes: Record<string, { name: string; groupName: string }>
  nextItemId: number
}

export interface PilotSavePayload {
  characterId: string
  originalAccountKey: string
  accountName: string
  account: PilotAccount
  character: PilotCharacter
  skills: Record<string, PilotSkill>
  items: Record<string, PilotItem>
}

export interface PilotLocationOption {
  value: string
  kind: "station" | "space" | "ship"
  shipID?: number
  locationID: number
  flagID: number
}

export function clonePilotValue<T>(value: T): T {
  return structuredClone(value)
}

export function draftOfPilot(detail: PilotDetail): PilotDraftData {
  return {
    characterId: detail.characterId,
    originalAccountKey: detail.originalAccountKey,
    accountName: detail.accountName,
    account: clonePilotValue(detail.account),
    character: clonePilotValue(detail.character),
    skills: clonePilotValue(detail.skills),
    items: clonePilotValue(detail.items),
    localizedTypes: clonePilotValue(detail.localizedTypes ?? {}),
    nextItemId: Number(detail.nextItemIdSeed) || 990000001,
  }
}

export function spForLevel(rank: unknown, level: unknown): number {
  const safeLevel = Math.max(0, Math.min(5, Number(level) || 0))
  const safeRank = Number(rank) > 0 ? Number(rank) : 1
  return Math.round(SKILL_POINTS_BY_LEVEL[safeLevel] * safeRank)
}

export function pilotSkillPoints(skills: Record<string, PilotSkill>): number {
  return Object.values(skills).reduce(
    (total, skill) => total + (Number(skill.skillPoints) || 0),
    0,
  )
}

function characterComparable(character: PilotCharacter): PilotCharacter {
  const copy = { ...character }
  delete copy.skillPoints
  return copy
}

export function pilotDraftDirty(detail: PilotDetail | null, draft: PilotDraftData | null): boolean {
  if (!detail || !draft) return false
  return (
    draft.originalAccountKey !== detail.originalAccountKey ||
    draft.accountName !== detail.accountName ||
    JSON.stringify(draft.account) !== JSON.stringify(detail.account) ||
    JSON.stringify(characterComparable(draft.character)) !==
      JSON.stringify(characterComparable(detail.character)) ||
    JSON.stringify(draft.skills) !== JSON.stringify(detail.skills) ||
    JSON.stringify(draft.items) !== JSON.stringify(detail.items)
  )
}

export function pilotSavePayload(detail: PilotDetail, draft: PilotDraftData): PilotSavePayload {
  return {
    characterId: detail.characterId,
    originalAccountKey: draft.originalAccountKey,
    accountName: String(draft.accountName || "").trim(),
    account: clonePilotValue(draft.account),
    character: {
      ...clonePilotValue(draft.character),
      skillPoints: Math.round(pilotSkillPoints(draft.skills)),
    },
    skills: clonePilotValue(draft.skills),
    items: clonePilotValue(draft.items),
  }
}

export function pilotDraftErrors(draft: PilotDraftData | null): string[] {
  if (!draft) return ["角色数据尚未加载"]
  const errors: string[] = []
  if (String(draft.accountName || "").trim() === "") {
    errors.push("账号名不能为空")
  }
  if (String(draft.character.characterName || "").trim() === "") {
    errors.push("角色名不能为空")
  }
  const balance = Number(draft.character.balance ?? 0)
  if (!Number.isFinite(balance) || balance < 0 || balance > MAX_WALLET) {
    errors.push("ISK 必须是 0 到 10 万亿之间的数字")
  }
  const plex = Number(draft.character.plexBalance ?? 0)
  if (!Number.isFinite(plex) || plex < 0) {
    errors.push("PLEX 必须是不小于 0 的数字")
  }
  const aur = Number(draft.character.aurBalance ?? 0)
  if (!Number.isFinite(aur) || aur < 0) {
    errors.push("AUR 必须是不小于 0 的数字")
  }
  const security = Number(draft.character.securityStatus ?? 0)
  if (!Number.isFinite(security) || security < -10 || security > 5) {
    errors.push("安全等级必须在 -10 到 5 之间")
  }
  return errors
}

export function setSkillLevel(
  draft: PilotDraftData,
  catalog: PilotSkillCatalogEntry,
  level: number,
): PilotDraftData {
  const safeLevel = Math.max(0, Math.min(5, Math.trunc(Number(level) || 0)))
  const key = String(catalog.typeID ?? catalog.skillKey)
  const rank = Number(catalog.skillRank) > 0 ? Number(catalog.skillRank) : 1
  const points = spForLevel(rank, safeLevel)
  const characterID = Number(draft.characterId)
  const existing = draft.skills[key]
  const base: PilotSkill = existing
    ? { ...existing }
    : {
        itemID: characterID * 100000 + Number(key),
        typeID: Number(key),
        ownerID: characterID,
        locationID: characterID,
        flagID: 7,
        categoryID: 16,
        groupID: catalog.groupID ?? null,
        groupName: catalog.groupName || "",
        itemName: catalog.itemName,
        published: catalog.published !== false,
        virtualSkillLevel: null,
        skillRank: rank,
      }
  Object.assign(base, {
    skillLevel: safeLevel,
    trainedSkillLevel: safeLevel,
    effectiveSkillLevel: safeLevel,
    skillRank: base.skillRank ?? rank,
    skillPoints: points,
    trainedSkillPoints: points,
    inTraining: false,
    trainingStartSP: points,
    trainingDestinationSP: points,
    trainingStartTime: null,
    trainingEndTime: null,
  })
  return { ...draft, skills: { ...draft.skills, [key]: base } }
}

export function removeSkill(draft: PilotDraftData, skillKey: string): PilotDraftData {
  const skills = { ...draft.skills }
  delete skills[String(skillKey)]
  return { ...draft, skills }
}

export function pilotItems(draft: PilotDraftData): PilotItem[] {
  return Object.values(draft.items)
}

export function pilotShips(draft: PilotDraftData): PilotItem[] {
  return pilotItems(draft)
    .filter((item) => Number(item.categoryID) === CATEGORY_SHIP)
    .sort((left, right) => pilotItemName(left).localeCompare(pilotItemName(right)))
}

export function pilotGoods(draft: PilotDraftData): PilotItem[] {
  return pilotItems(draft)
    .filter((item) => Number(item.categoryID) !== CATEGORY_SHIP)
    .sort((left, right) => pilotItemName(left).localeCompare(pilotItemName(right)))
}

export function pilotItemName(item: PilotItem): string {
  return String(item.shipName || item.itemName || `Item ${item.itemID}`)
}

export function pilotContentsOf(draft: PilotDraftData, item: PilotItem): PilotItem[] {
  return pilotItems(draft).filter(
    (candidate) => String(candidate.locationID) === String(item.itemID),
  )
}

export function pilotIsActiveShip(draft: PilotDraftData, item: PilotItem): boolean {
  return String(item.itemID) === String(draft.character.shipID)
}

export function pilotLocationOptions(
  draft: PilotDraftData,
  { forShip = false, item = null }: { forShip?: boolean; item?: PilotItem | null } = {},
): PilotLocationOption[] {
  const options: PilotLocationOption[] = []
  if (draft.character.stationID) {
    options.push({
      value: "station",
      kind: "station",
      locationID: Number(draft.character.stationID),
      flagID: FLAG_HANGAR,
    })
  }
  if (forShip && draft.character.solarSystemID) {
    options.push({
      value: "space",
      kind: "space",
      locationID: Number(draft.character.solarSystemID),
      flagID: FLAG_SPACE,
    })
  }
  if (!forShip) {
    for (const ship of pilotShips(draft)) {
      if (item && String(ship.itemID) === String(item.itemID)) continue
      options.push({
        value: `cargo:${ship.itemID}`,
        kind: "ship",
        shipID: Number(ship.itemID),
        locationID: Number(ship.itemID),
        flagID: FLAG_CARGO,
      })
    }
  }
  if (
    item &&
    !options.some(
      (option) =>
        Number(option.locationID) === Number(item.locationID) &&
        Number(option.flagID) === Number(item.flagID),
    )
  ) {
    options.push({
      value: "current",
      kind:
        Number(item.flagID) === FLAG_SPACE
          ? "space"
          : Number(item.flagID) === FLAG_CARGO
            ? "ship"
            : "station",
      locationID: Number(item.locationID),
      flagID: Number(item.flagID),
    })
  }
  return options
}

export function pilotCurrentLocationValue(
  item: PilotItem,
  options: PilotLocationOption[],
): string {
  return (
    options.find(
      (option) =>
        Number(option.locationID) === Number(item.locationID) &&
        Number(option.flagID) === Number(item.flagID),
    )?.value ??
    options[0]?.value ??
    ""
  )
}

function mintItemID(draft: PilotDraftData): { draft: PilotDraftData; itemID: number } {
  let next = Number(draft.nextItemId) || 990000001
  while (draft.items[String(next)]) next += 1
  return {
    draft: { ...draft, nextItemId: next + 1 },
    itemID: next,
  }
}

export function addShip(
  draft: PilotDraftData,
  type: PilotShipCatalogEntry,
  name: string,
  location: PilotLocationOption,
  quantity = 1,
): PilotDraftData {
  const minted = mintItemID(draft)
  const itemID = minted.itemID
  const label = String(name || "").trim() || type.name
  const amount = Math.max(1, Math.round(Number(quantity) || 1))
  const stacked = amount > 1
  const ship: PilotItem = {
    itemID,
    typeID: Number(type.typeID),
    ownerID: Number(draft.characterId),
    locationID: location.locationID,
    flagID: location.flagID,
    // 单艘仍是装配好的单例（quantity -1 / singleton 1）；多艘走打包堆叠
    // （quantity=N / singleton 0），与游戏里同一舰船可堆叠的表现一致。
    quantity: stacked ? amount : -1,
    stacksize: 1,
    singleton: stacked ? 0 : 1,
    groupID: type.groupID ?? null,
    categoryID: CATEGORY_SHIP,
    customInfo: "",
    itemName: label,
    mass: type.mass ?? 0,
    volume: type.volume ?? 0,
    capacity: type.capacity ?? 0,
    radius: type.radius ?? 0,
    spaceState:
      location.flagID === FLAG_SPACE ? defaultSpaceState(location.locationID) : null,
    conditionState: {
      damage: 0,
      charge: 1,
      armorDamage: 0,
      shieldCharge: 1,
      incapacitated: false,
    },
    shipID: itemID,
    shipTypeID: Number(type.typeID),
    shipName: label,
  }
  return {
    ...minted.draft,
    localizedTypes: {
      ...minted.draft.localizedTypes,
      [String(type.typeID)]: {
        name: type.displayName ?? type.name,
        groupName: type.displayGroupName ?? type.groupName,
      },
    },
    items: { ...minted.draft.items, [String(itemID)]: ship },
  }
}

export function addItem(
  draft: PilotDraftData,
  type: PilotTypeSearchEntry,
  quantity: number,
  location: PilotLocationOption,
): PilotDraftData {
  const minted = mintItemID(draft)
  const amount = Math.max(1, Math.round(Number(quantity) || 1))
  const item: PilotItem = {
    itemID: minted.itemID,
    typeID: Number(type.typeID),
    ownerID: Number(draft.characterId),
    locationID: location.locationID,
    flagID: location.flagID,
    quantity: amount,
    stacksize: amount,
    singleton: 0,
    groupID: type.groupID ?? null,
    categoryID: type.categoryID ?? null,
    customInfo: "",
    itemName: type.name,
    mass: type.mass ?? 0,
    volume: type.volume ?? 0,
    capacity: type.capacity ?? 0,
    radius: type.radius ?? 0,
  }
  return {
    ...minted.draft,
    localizedTypes: {
      ...minted.draft.localizedTypes,
      [String(type.typeID)]: {
        name: type.displayName ?? type.name,
        groupName: type.displayGroupName ?? type.groupName,
      },
    },
    items: { ...minted.draft.items, [String(minted.itemID)]: item },
  }
}

export function removePilotItem(draft: PilotDraftData, item: PilotItem): PilotDraftData {
  const doomed = new Set([String(item.itemID)])
  let grew = true
  while (grew) {
    grew = false
    for (const candidate of pilotItems(draft)) {
      if (!doomed.has(String(candidate.itemID)) && doomed.has(String(candidate.locationID))) {
        doomed.add(String(candidate.itemID))
        grew = true
      }
    }
  }
  const items = { ...draft.items }
  for (const key of doomed) delete items[key]
  return { ...draft, items }
}

export function setItemQuantity(
  draft: PilotDraftData,
  item: PilotItem,
  quantity: number,
): PilotDraftData {
  const amount = Math.max(1, Math.round(Number(quantity) || 1))
  return {
    ...draft,
    items: {
      ...draft.items,
      [String(item.itemID)]: { ...item, quantity: amount, stacksize: amount },
    },
  }
}

/** 舰船数量：1 艘回到单例语义（quantity -1 / singleton 1），多艘走打包堆叠。 */
export function setShipQuantity(
  draft: PilotDraftData,
  item: PilotItem,
  quantity: number,
): PilotDraftData {
  const amount = Math.max(1, Math.round(Number(quantity) || 1))
  return {
    ...draft,
    items: {
      ...draft.items,
      [String(item.itemID)]:
        amount > 1
          ? { ...item, quantity: amount, stacksize: 1, singleton: 0 }
          : { ...item, quantity: -1, stacksize: 1, singleton: 1 },
    },
  }
}

export function movePilotItem(
  draft: PilotDraftData,
  item: PilotItem,
  location: PilotLocationOption,
): PilotDraftData {
  return {
    ...draft,
    items: {
      ...draft.items,
      [String(item.itemID)]: {
        ...item,
        locationID: location.locationID,
        flagID: location.flagID,
        spaceState:
          Number(item.categoryID) === CATEGORY_SHIP
            ? location.flagID === FLAG_SPACE
              ? (item.spaceState ?? defaultSpaceState(location.locationID))
              : null
            : item.spaceState,
      },
    },
  }
}

export function renamePilotShip(
  draft: PilotDraftData,
  item: PilotItem,
  name: string,
): PilotDraftData {
  const label = String(name || "").trim()
  if (!label) return draft
  const active = pilotIsActiveShip(draft, item)
  return {
    ...draft,
    character: active ? { ...draft.character, shipName: label } : draft.character,
    items: {
      ...draft.items,
      [String(item.itemID)]: { ...item, shipName: label, itemName: label },
    },
  }
}

function defaultSpaceState(systemID: number): Record<string, unknown> {
  return {
    systemID,
    position: { x: 0, y: 0, z: 0 },
    velocity: { x: 0, y: 0, z: 0 },
    direction: { x: 1, y: 0, z: 0 },
    targetPoint: { x: 0, y: 0, z: 0 },
    speedFraction: 0,
    mode: "STOP",
    targetEntityID: null,
    followRange: 0,
    orbitDistance: 0,
    orbitNormal: { x: 0, y: 0, z: 1 },
    orbitSign: 1,
    warpState: null,
  }
}
