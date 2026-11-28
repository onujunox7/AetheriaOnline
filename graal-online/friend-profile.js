'use strict';
const crypto = require('node:crypto');
const looks = require('./custom-looks');
const parse = value => {
  try {
    const result = typeof value === 'string' ? JSON.parse(value) : value;
    return result && typeof result === 'object' && !Array.isArray(result) ? result : {};
  } catch { return {}; }
};
const text = (value, limit) => typeof value === 'string' ? value.replace(/[\u0000-\u001f\u007f<>]/g, '').trim().slice(0, limit) : '';
const number = (value, maximum, fallback = 0) => Number.isFinite(Number(value)) ? Math.max(0, Math.min(maximum, Math.floor(Number(value)))) : fallback;

module.exports = function friendProfile(account, state, player, full = false) {
  const data = account?.data || {};
  const skin = parse(data.graal_skin_v2);
  const savedProfile = parse(data.graal_profile_v1);
  const savedEquipment = parse(data.graal_equip_v1).e || {};
  const active = player?.ok ? player : null;
  const equipment = active?.e || savedEquipment;
  const appearance = {
    b: number(active?.b ?? skin.b, 19, 19),
    h: number(active?.h ?? skin.h, 36, 36),
    e: {
      h: number(equipment.h, 6, 6), s: number(equipment.s, 6, 6), d: number(equipment.d, 6, 6),
      hat: typeof state?.hat === 'string' ? state.hat : text(data.graal_hat_equip, 40)
    },
    c: null
  };
  const colors = active?.c ?? skin.c;
  if (Array.isArray(colors) && colors.length === 5) {
    appearance.c = colors.map(color => typeof color === 'string' && /^#[a-f0-9]{6}$/i.test(color) ? color : null);
  }
  const current = looks.selected(state);
  const animations = active?.lookAnimation || looks.animation(state);
  const source = (field, kind) => active && Object.hasOwn(active, field) ? active[field] : current[kind];
  const sources = { body: source('bs', 'body'), head: source('hs', 'head'),
    sword: source('ss', 'sword'), shield: source('ds', 'shield'), hat: source('ts', 'hat') };
  const nm = text(active?.nm, 24);
  const nickname = nm && nm !== '?' ? nm : text(data.graal_nick, 24);
  const revision = crypto.createHash('sha256').update(JSON.stringify([nickname, appearance, sources.head, sources.hat, state?.looks?.equipped])).digest('hex').slice(0, 24);
  const result = { nm: nickname, appearance, revision };
  if (!full) return result;
  const publicData = active?.pi || savedProfile;
  const profile = {};
  for (const key of ['el', 'pk', 'sl', 'dk', 'ks', 'kb', 'ss', 'sb', 'kills']) profile[key] = number(publicData[key], 1000000000);
  profile.kills = number(active?.pi?.kills ?? state?.kills ?? parse(data.graal_classic_save_v1).kills, 1000000000);
  for (const key of ['tt', 'st', 'gn', 'bd', 'lg', 'co', 'th', 'bc']) profile[key] = text(publicData[key], key === 'st' ? 40 : 16);
  profile.pt = number(active?.pi?.pt ?? data.graal_playtime, 1000000000);
  profile.spo = publicData.spo ? 1 : 0;
  profile._b = appearance.b;
  profile._h = appearance.h;
  result.profile = profile;
  result.skins = {};
  for (const kind of looks.KINDS) {
    const png = sources[kind];
    if (typeof png === 'string' && png.startsWith('data:image/png;base64,') && png.length <= 90000) {
      result.skins[kind] = { png, animation: animations?.[kind] || null };
    }
  }
  return result;
};
