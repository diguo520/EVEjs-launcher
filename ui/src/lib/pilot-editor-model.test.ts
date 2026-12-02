import { describe, expect, it } from "vitest"

import {
  MAX_WALLET,
  addItem,
  addShip,
  draftOfPilot,
  movePilotItem,
  pilotCurrentLocationValue,
  pilotDraftDirty,
  pilotDraftErrors,
  pilotGoods,
  pilotLocationOptions,
  pilotSavePayload,
  pilotShips,
  pilotSkillPoints,
  removePilotItem,
  removeSkill,
  renamePilotShip,
  setItemQuantity,
  setShipQuantity,
  setSkillLevel,
  spForLevel,
  type PilotDetail,
  type PilotSkillCatalogEntry,
  type PilotShipCatalogEntry,
  type PilotTypeSearchEntry,
} from "@/lib/pilot-editor-model"

function detailOf(): PilotDetail {
  return {
    summary: {
      characterId: "90000001",
      characterName: "Test Pilot",
      accountId: 42,
      accountName: "alpha",
      banned: false,
      isGM: false,
      corporationName: "Test Corp",
      stationName: "Jita IV",
      solarSystemName: "Jita",
      shipName: "Rifter",
      shipTypeID: 587,
      balance: 1000,
      plexBalance: 100,
      aurBalance: 50,
      skillPoints: 0,
      securityStatus: 0,
      itemCount: 1,
      shipCount: 1,
      skillCount: 0,
      warningMessages: [],
    },
    originalAccountKey: "alpha",
    accountName: "alpha",
    account: { id: 42, isGM: false, banned: false },
    characterId: "90000001",
    character: {
      accountId: 42,
      characterName: "Test Pilot",
      balance: 1000,
      plexBalance: 100,
      aurBalance: 50,
      skillPoints: 0,
      securityStatus: 0,
      daysLeft: 30,
      description: "Bio",
      shipID: 990000001,
      shipName: "Rifter",
      stationID: 60003760,
      solarSystemID: 30000142,
    },
    skills: {},
    items: {
      "990000001": {
        itemID: 990000001,
        typeID: 587,
        ownerID: 90000001,
        locationID: 60003760,
        flagID: 4,
        quantity: -1,
        stacksize: 1,
        categoryID: 6,
        itemName: "Rifter",
        shipName: "Rifter",
        shipID: 990000001,
        shipTypeID: 587,
      },
    },
    skillsList: [],
    itemsList: [],
    references: {},
    warningMessages: [],
    nextItemIdSeed: 990000002,
  }
}

const skillCatalog = (): PilotSkillCatalogEntry[] => [
  {
    skillKey: "3300",
    typeID: 3300,
    itemName: "Gunnery",
    groupName: "Gunnery",
    groupID: 255,
    skillRank: 2,
  },
  {
    skillKey: "3327",
    typeID: 3327,
    itemName: "Spaceship Command",
    groupName: "Navigation",
    groupID: 257,
    skillRank: 1,
  },
]

const shipCatalog: PilotShipCatalogEntry = {
  typeID: 587,
  name: "Rifter",
  groupName: "Frigate",
  groupID: 25,
  categoryID: 6,
  mass: 1,
  volume: 1,
  capacity: 1,
  radius: 1,
}

const itemType: PilotTypeSearchEntry = {
  typeID: 34,
  name: "Tritanium",
  groupName: "Mineral",
  groupID: 18,
  categoryID: 4,
  mass: 1,
  volume: 0.01,
}

describe("角色工作副本与技能", () => {
  it("工作副本是深拷贝，不改服务端回包", () => {
    const detail = detailOf()
    const draft = draftOfPilot(detail)
    draft.accountName = "renamed"
    draft.character.bio = "changed"
    expect(detail.accountName).toBe("alpha")
    expect(detail.character.bio).toBeUndefined()
    expect(pilotDraftDirty(detail, draft)).toBe(true)
  })

  it("技能等级按 rank 换算技能点，并移除技能", () => {
    const draft = draftOfPilot(detailOf())
    let next = setSkillLevel(draft, skillCatalog()[0], 5)
    expect(next.skills["3300"].skillPoints).toBe(spForLevel(2, 5))
    expect(pilotSkillPoints(next.skills)).toBe(next.skills["3300"].skillPoints)
    next = removeSkill(next, "3300")
    expect(next.skills).toEqual({})
  })

  it("保存载荷会重算 character.skillPoints", () => {
    const detail = detailOf()
    const next = setSkillLevel(draftOfPilot(detail), skillCatalog()[1], 4)
    const payload = pilotSavePayload(detail, next)
    expect(payload.character.skillPoints).toBe(pilotSkillPoints(next.skills))
  })
})

describe("机库与物品", () => {
  it("新增舰船和物品会分配唯一 itemID", () => {
    const draft = draftOfPilot(detailOf())
    const station = pilotLocationOptions(draft)[0]
    const withShip = addShip(draft, { ...shipCatalog, typeID: 588, name: "Rupture" }, "", station)
    expect(pilotShips(withShip)).toHaveLength(2)
    const withItem = addItem(
      withShip,
      { ...itemType, displayName: "三钛合金", displayGroupName: "矿物" },
      1000,
      station,
    )
    expect(pilotGoods(withItem)).toHaveLength(1)
    expect(withItem.nextItemId).toBeGreaterThan(draft.nextItemId)
    expect(pilotShips(withItem)).toHaveLength(2)
    expect(withItem.localizedTypes["34"]).toEqual({
      name: "三钛合金",
      groupName: "矿物",
    })
    expect(pilotSavePayload(detailOf(), withItem)).not.toHaveProperty(
      "localizedTypes",
    )
  })

  it("删除舰船会级联删除货舱内容", () => {
    const draft = draftOfPilot(detailOf())
    const ship = pilotShips(draft)[0]
    const cargo = pilotLocationOptions(draft).find((option) => option.value === `cargo:${ship.itemID}`)
    expect(cargo).toBeTruthy()
    const withItem = addItem(draft, itemType, 10, cargo!)
    expect(pilotGoods(withItem)).toHaveLength(1)
    const removed = removePilotItem(withItem, ship)
    expect(pilotShips(removed)).toHaveLength(0)
    expect(pilotGoods(removed)).toHaveLength(0)
  })

  it("舰船支持堆叠数量：多艘走打包语义，改回 1 艘恢复单例", () => {
    const draft = draftOfPilot(detailOf())
    const station = pilotLocationOptions(draft)[0]
    const stacked = addShip(
      draft,
      { ...shipCatalog, typeID: 588, name: "Rupture" },
      "",
      station,
      5,
    )
    const ship = pilotShips(stacked).find((item) => Number(item.typeID) === 588)!
    expect(ship.quantity).toBe(5)
    expect(ship.singleton).toBe(0)

    const single = setShipQuantity(stacked, ship, 1)
    const back = pilotShips(single).find((item) => Number(item.typeID) === 588)!
    expect(back.quantity).toBe(-1)
    expect(back.singleton).toBe(1)
  })

  it("移动、改数量、改船名都返回新工作副本", () => {
    const draft = draftOfPilot(detailOf())
    const ship = pilotShips(draft)[0]
    const station = pilotLocationOptions(draft)[0]
    const withItem = addItem(draft, itemType, 10, station)
    const item = pilotGoods(withItem)[0]
    const cargo = pilotLocationOptions(withItem).find(
      (option) => option.value === `cargo:${ship.itemID}`,
    )!
    const moved = movePilotItem(withItem, item, cargo)
    expect(pilotCurrentLocationValue(pilotGoods(moved)[0], pilotLocationOptions(moved))).toBe(
      cargo.value,
    )
    const counted = setItemQuantity(moved, pilotGoods(moved)[0], 42)
    expect(pilotGoods(counted)[0].quantity).toBe(42)
    const renamed = renamePilotShip(counted, ship, "Test Rifter")
    expect(pilotShips(renamed)[0].shipName).toBe("Test Rifter")
    expect(renamed.character.shipName).toBe("Test Rifter")
  })
})

describe("本地预校验", () => {
  it("拦截空名称、超限 ISK、负 PLEX/AUR 与非法安全等级", () => {
    const detail = detailOf()
    const draft = draftOfPilot(detail)
    draft.accountName = ""
    draft.character.characterName = ""
    draft.character.balance = MAX_WALLET + 1
    draft.character.plexBalance = -1
    draft.character.aurBalance = -1
    draft.character.securityStatus = 9
    expect(pilotDraftErrors(draft)).toEqual(
      expect.arrayContaining([
        "账号名不能为空",
        "角色名不能为空",
        "ISK 必须是 0 到 10 万亿之间的数字",
        "PLEX 必须是不小于 0 的数字",
        "AUR 必须是不小于 0 的数字",
        "安全等级必须在 -10 到 5 之间",
      ]),
    )
  })
})
