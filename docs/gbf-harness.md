# gbf-harness: notes for this repo

[confidantduk/gbf-harness](https://github.com/confidantduk/gbf-harness) is a Claude
plugin of GBF *advice* skills (`gbf-world`, `gbf-calc`, `gbf-wiki-nav`,
`gbf-team-builder`, `gbf-grid-builder`, `gbf-farm-planner`, `gbf-setup`,
`gbf-roster`, `gbf-capture`, `gbf-session-retro`). It shares no code with this bot
and is not a dependency. It is installed locally as a plugin, so the full text of
every skill is loadable on demand; this file records only the parts that touch
**this codebase**, so nothing here needs re-reading the plugin.

Install, for a fresh machine:

```
/plugin marketplace add confidantduk/gbf-harness
/plugin install gbf-harness@gbf-harness
```

## Why it is relevant here

`gbf-capture` reads the live game the same way `src/core/network-listener.js` does:
drive the logged-in page, observe its own XHR responses, never send or edit a
request. Its route table and payload map are reusable if this bot ever grows an
inventory or grid reader. `gbf-calc`'s HAR tooling parses the same battle response
shapes `src/bot/battle-handler.js` already listens to.

Its account-safety stance matches this repo's: read-only, human-paced (2.5-4s
randomised between page loads), stop at any captcha, never touch a button that
spends, sells, uncaps or saves. The one state change it allows itself is the list
filter dialog, which it records and restores.

## Game endpoints, as the harness maps them

Both `POST /rest/raid/<action>.json` (solo quests, Trial Battles) and
`POST /rest/multiraid/<action>.json` (raids). Actions: `start`,
`normal_attack_result`, `ability_result`, `summon_result`, `fatal_chain_result`.

| Where | Field | Meaning |
|---|---|---|
| `start.json` | `boss.param[]` | Enemy name (`monster`), level, `hpmax`, attribute. No DEF |
| `start.json` | `player.param[]`, `summon`, `supporter`, `weapon` | Party, summons, main hand id. No ATK |
| `scenario[]` cmd `attack` | `damage` | Per swing: main hit plus echo/bonus as separate entries. Each has `value`, `critical`, `color`, `hp` (foe HP after), `miss`, `guard`. `total_attack_num` 1/2/3 = single/DA/TA |
| cmd `special`, `special_npc`, `super` | `list[].damage[]` | C.A. hits |
| cmd `damage`, `loop_damage` | `list[]` | Skill hits |
| cmd `summon` | `list[].damage[]` | Summon call damage |
| cmd `condition` | `condition.buff/debuff[].status` | Status **ids only**, no values |

Supplemental damage is folded into the main hit's `value`, never a separate entry.
A HAR can hold several fights; `start.json` marks each one.

Request URLs carry `uid`, `token` and `sid` as query parameters, and the game's
start-page document holds session state. Neither is ever safe to log or echo. This
repo's "Security Notes" rule (session tokens stay in the Puppeteer cache, never
logged) covers the same ground.

## Party screen deck payload

Everything sits under `deck.pc`, not at the top level.

| Path | Meaning |
|---|---|
| `param.attack` / `.hp` | MC ATK/HP. Grid ATK% skills NOT included |
| `weapons["1".."13"]` | Grid slots (10 + 3 additional); slot 1 is the main hand |
| `weapons[n].param.odiant.exorcision_level` | Odious Exorcision, 1-5 |
| `weapons[n].param.augment_image` / `.augment_skill_info` | Befoulment type by name and value |
| `summons["1".."5"]`, `sub_summons["1".."2"]` | Main + 4 subs, 2 sub-aura slots |
| `damage_info.assumed_advantage_damage` / `assumed_normal_damage` | Server's own damage estimate |
| `damage_info.effect_value_info` | Per-category totals, post-aura |
| `damage_info.weapon_skill_enhance_param` | Aura totals: `_enhance` Optimus, `_magna` Omega, `_evil` Odious |

Only `weapons`, `summons`, `param` and `damage_info` carry data; the rest is UI
templates and session state.

## Inventory routes (hash navigation)

| Screen | Hash route | Page size |
|---|---|---|
| Weapons | `#list/-1/<page>/0/1` | 20 |
| Summons | `#list/-1/<page>/0/2` | 20 |
| Characters | `#list/-1/<page>/0/3` | 20 |
| Stash index | `#container` (each tile's `data-href` holds the stash id) | - |
| Weapon stash p1 | `#container/list/weapon/<stashId>/<stashNo>` | 20 |
| Weapon stash pN | `#container/list/weapon/<stashId>/<stashNo>/<page>/list` | 20 |
| Party deck | `#party/index/<slot><party>/weapon/0` (194 = slot 19, party 4) | - |

Stash ids differ per account; read them live from `#container`. A request fires
only on a hash *change*, so from page 1 you must scan from the last page down.
List-filter key `6` is the element: `100000` fire, `010000` water, `001000` earth,
`000100` wind, `000010` light, `000001` dark.

## Befoulment type ids

`skill_id` in `augment_skill_info`. Any other id is not a known befoulment.

| id | Type | id | Type |
|---|---|---|---|
| 2873 | ATK down | 2878 | Debuff success down |
| 2874 | Skill DMG down | 2879 | HP down |
| 2875 | C.A. DMG down | 2880 | DEF down |
| 2877 | Multiattack down | 2881 | Turn DMG |

Permeation ("Prm N" in the in-game overlay) is a different, fixed number and never
the Exorcision level.

## Game facts worth having while reading this bot's code

- **Full auto** presses yellow, blue then red skills left to right as they come off
  cooldown; never green or purple, never anything needing ally selection. A skill
  skipped once is skipped for that whole turn. Only the Quick Summon is auto-called,
  and it fires as soon as it is off cooldown, so its first call is turn 1. This is
  why `battle-handler.js` cannot hold a summon or a skill for a later turn.
- **Battle system V2** (Six-Dragon, Odious, Revans, Hexa, Dark Rapture Zero and
  other recent endgame) has no mode bar: Overdrive and Break are status effects,
  omens appear at end of turn and at most one per turn, and Guard / Auto Guard and
  Fated Chain exist. Everything else is V1.
- **Element cycle:** Fire > Wind > Earth > Water > Fire; Light and Dark beat each
  other. A raid named for an element is fought in the element that beats it, so a
  raid's name never gives the team's element.
- **A name collides.** One boss name can be a solo Free Quest, a co-op `_(Raid)`
  and a `_(Hard)`, each with different HP and rules. URL parsing in
  `src/utils/game-url.js` only tells you the quest or raid id, never which version.

## What this repo does NOT take from it

The harness stores no raid strategies, rosters or drop rates on purpose: anything a
patch can change is read live from gbf.wiki each time. Do not copy its skill text
into this codebase, and do not treat the dated figures in it (caps, prices, tier
lists) as current without re-reading the source page.
