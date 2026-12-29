/**
 * The achievements catalogue (design 121). Run: `npm test`.
 *
 * The design's counts were Wars of Liberty 36 achievements / 40 medals and The Asian Dynasties
 * 37 / 41 ("Promotion" gives one medal per age); the medals added on 2026-11-26 bring them to
 * 59 / 63 and 48 / 52, and the platinum feats to 68 / 72 and 57 / 61. The 29 of 2026-12-21 are Wars
 * of Liberty's alone: 97 / 101. Those are still the lists of a launcher that does not know the general
 * one; since design 169 the lists are 67, 39, 21 and 9 (general.test.ts). The name keys are what decide whether a stored
 * match counts toward a civilization or map medal at all, so their refusals matter as much as
 * their matches.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import {
    allOf, catalogFor, civKey, collectorGoal, legacyCatalogFor, mapKey, medalsIn, CIV_LISTS, GENERAL_KEY, MAP_LISTS, TAD_FAMILIES,
    TAD_KEY, WOL_CONTINENTS,
} from './catalog';

/** What a launcher that does not know the general list is sent. */
const before = (mod: string) => legacyCatalogFor(mod).flatMap((g) => g.items);

test('an older launcher is sent 97 achievements and 101 medals of Wars of Liberty, 57 and 61 of TAD', () => {
    assert.equal(before('wol').length, 97);
    assert.equal(medalsIn(legacyCatalogFor('wol')), 101);
    assert.equal(before(TAD_KEY).length, 57);
    assert.equal(medalsIn(legacyCatalogFor(TAD_KEY)), 61);
});

test('no medal of before is lost: each is general or stays in its mod', () => {
    const general = new Set(allOf(GENERAL_KEY).map((d) => d.id));
    for (const mod of ['wol', TAD_KEY, 'improvement-mod']) {
        const own = new Map(allOf(mod).map((d) => [d.id, d]));
        for (const d of before(mod)) {
            assert.ok(general.has(d.id) !== own.has(d.id), `${mod}: ${d.id}`);
            if (own.has(d.id)) assert.equal(own.get(d.id), d, `${mod}: ${d.id} is the same one`);
        }
        const added = [...own.keys()].filter((id) => !before(mod).some((d) => d.id === id));
        assert.deepEqual(added, ['mod_first', 'mod_regular', 'mod_banner', 'mod_soul', 'mod_complete'], mod);
    }
});

test("Wars of Liberty's four continents are its 48 civilizations, each once", () => {
    const all = Object.values(WOL_CONTINENTS).flat();
    assert.equal(all.length, 48);
    assert.equal(new Set(all).size, 48);
    for (const k of all) assert.ok(CIV_LISTS.wol!.includes(k), k);
});

test("every civilization a Wars of Liberty war names is one the mod has", () => {
    const wars = catalogFor('wol').find((g) => g.id === 'historical_wars')!;
    assert.equal(wars.items.length, 17);
    for (const def of wars.items) {
        assert.equal(def.rule.kind, def.id === 'historian' ? 'whole_group' : 'matchup_win');
        if (def.rule.kind !== 'matchup_win') continue;
        for (const side of [def.rule.mine, def.rule.theirs]) {
            assert.ok(Array.isArray(side) && side.length > 0, def.id);
            for (const k of side as readonly string[]) assert.ok(CIV_LISTS.wol!.includes(k), `${def.id}: ${k}`);
        }
    }
});

test('only Wars of Liberty has the continents, the wars and the medals of 2026-12-21', () => {
    for (const mod of [TAD_KEY, 'improvement-mod']) {
        const ids = [...allOf(mod), ...before(mod)].map((a) => a.id);
        assert.ok(!ids.includes('africa_oceania') && !ids.includes('war_pacific'), mod);
        for (const id of ['historian', 'marathon', 'explorer', 'patron', 'polymath']) assert.ok(!ids.includes(id), `${mod}: ${id}`);
    }
});

test('a mod without a civilization list has no "Citizen of the World"', () => {
    const ids = [...allOf('improvement-mod'), ...before('improvement-mod')].map((a) => a.id);
    assert.ok(!ids.includes('citizen_of_the_world'));
    assert.equal(before('improvement-mod').length, 55);
    assert.equal(medalsIn(legacyCatalogFor('improvement-mod')), 59);
});

test('ids are unique within each list', () => {
    for (const mod of [GENERAL_KEY, 'wol', TAD_KEY, 'other']) {
        for (const ids of [allOf(mod), before(mod)].map((list) => list.map((a) => a.id))) {
            assert.equal(new Set(ids).size, ids.length, mod);
        }
    }
});

test('every group has an enamel colour of the seven', () => {
    for (const mod of [GENERAL_KEY, 'wol', TAD_KEY]) {
        for (const g of [...catalogFor(mod), ...legacyCatalogFor(mod)]) assert.ok(g.enamel >= 0 && g.enamel <= 7, g.id);
    }
});

test("TAD's families are 8 European, 3 native and 3 Asian, 14 in all", () => {
    assert.equal(TAD_FAMILIES.european.length, 8);
    assert.equal(TAD_FAMILIES.native.length, 3);
    assert.equal(TAD_FAMILIES.asian.length, 3);
    assert.equal(new Set([...TAD_FAMILIES.european, ...TAD_FAMILIES.native, ...TAD_FAMILIES.asian]).size, 14);
});

test('a Spanish TAD install names the same civilizations', () => {
    assert.equal(civKey('Españoles'), 'spanish');
    assert.equal(civKey('Británicos'), 'british');
    assert.equal(civKey('Iroqueses'), 'iroquois');
    assert.equal(civKey('Indios'), 'indians');
    assert.equal(civKey('Japoneses'), 'japanese');
});

test("Wars of Liberty's list matches the names its own players send", () => {
    // The WoL launcher sends the English display names; aliases must not move them off the list.
    for (const name of ['Haudenosaunee', 'Lakota', 'United States', 'Austro-Hungarians', 'Danes']) {
        assert.ok(CIV_LISTS.wol!.includes(civKey(name)), name);
    }
    assert.equal(CIV_LISTS.wol!.length, 48);
    assert.equal(new Set(CIV_LISTS.wol).size, 48);
});

test('a Wars of Liberty in Spanish names the same forty-eight', () => {
    // As its published translation (ES-LA) writes them, in the order of the English list.
    const spanish = [
        'Etíopes', 'Egipcios', 'Zulúes', 'Estados Unidos', 'Australianos', 'Canadienses', 'Chinos',
        'Indios', 'Japoneses', 'Coreanos', 'Austrohúngaros', 'Belgas', 'Británicos', 'Daneses', 'Holandeses',
        'Franceses', 'Alemanes', 'Italianos', 'Otomanos', 'Portugueses', 'Rusos', 'Españoles', 'Suecos',
        'Argentinos', 'Bolivianos', 'Brasileños', 'Centroamericanos', 'Chilenos', 'Colombianos',
        'Haitianos', 'Mexicanos', 'Paraguayos', 'Peruanos', 'Uruguayos', 'Afganos', 'Persas',
        'Saudíes', 'Uzbecos', 'Búlgaros', 'Griegos', 'Rumanos', 'Serbios', 'Haudenosaunee', 'Inca',
        'Lakota', 'Mapuche', 'Tupí', 'Maorí',
    ];
    assert.deepEqual(spanish.map(civKey), [...CIV_LISTS.wol!]);
});

test('a missing civilization has no key and never counts', () => {
    assert.equal(civKey(null), '');
    assert.equal(civKey('   '), '');
});

test('map names lose their pack prefix, their size and their spelling', () => {
    assert.equal(mapKey('ESOC_Baja California'), 'bajacalifornia');
    assert.equal(mapKey('ESOC Yukon'), 'yukon');
    assert.equal(mapKey('great plainsLarge'), 'greatplains');
    assert.equal(mapKey('silkRoad'), 'silkroad');
    assert.equal(mapKey('himalayasUpper'), 'himalayas');
    assert.equal(mapKey('Great_Plains'), 'greatplains');
    assert.equal(mapKey(null), '');
});

test("a lowercase map is not mistaken for a pack prefix", () => {
    // "amazonia" has no capitals before a separator: nothing is stripped.
    assert.equal(mapKey('amazonia'), 'amazonia');
    assert.equal(mapKey('new england'), 'newengland');
});

test("TAD's Asian maps are the ten of the expansion", () => {
    assert.equal(MAP_LISTS.tad_asian.length, 10);
    assert.ok(MAP_LISTS.tad_asian.includes(mapKey('yellow riverDry')));
});

test('every list ends on the platinum feats, and only they are platinum', () => {
    const endsOn = (groups: ReturnType<typeof catalogFor>, count: number, last: string, name: string) => {
        const feats = groups[groups.length - 1]!;
        assert.equal(feats.id, 'feats', name);
        assert.equal(feats.items.length, count, name);
        assert.equal(feats.items[feats.items.length - 1]!.id, last, name);
        for (const g of groups) for (const i of g.items) assert.equal(i.metal === 'p', g.id === 'feats', `${name}: ${i.id}`);
    };
    endsOn(catalogFor(GENERAL_KEY), 10, 'living_legend', 'general');
    for (const mod of ['wol', TAD_KEY, 'improvement-mod']) {
        endsOn(catalogFor(mod), 2, 'mod_complete', mod);
        endsOn(legacyCatalogFor(mod), mod === 'wol' ? 11 : 9, 'living_legend', `${mod}, before`);
    }
});

test('Living Legend asks three in four of the other general medals, and says so', () => {
    assert.equal(collectorGoal(GENERAL_KEY), 50);
    const condition = (list: ReturnType<typeof allOf>) => list.find((d) => d.id === 'living_legend')!.condition;
    assert.equal(condition(allOf(GENERAL_KEY)), 'Earn three in four of the general medals');
    // In a mod's list of before it is still that game's.
    assert.equal(condition(before('wol')), "Earn three in four of this game's medals");
});
