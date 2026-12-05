'use strict';

const { randomUUID } = require('node:crypto');

const key = 'filament_library_tested_parameters';
const limits = {
  temperature: [1, 300, true], first_layer_temperature: [1, 300, true],
  bed_temperature: [0, 120, true], first_layer_bed_temperature: [0, 120, true],
  extrusion_multiplier: [0.1, 2, false], filament_max_volumetric_speed: [0, 100, false]
};
const parameterLabels = {
  temperature: ['Nozzle', '°C'],
  first_layer_temperature: ['First-layer nozzle', '°C'],
  bed_temperature: ['Bed', '°C'],
  first_layer_bed_temperature: ['First-layer bed', '°C'],
  extrusion_multiplier: ['Extrusion multiplier', '×'],
  filament_max_volumetric_speed: ['Max volumetric flow', 'mm³/s']
};

function decodeRoll(spool) {
  if (!spool || !Number.isSafeInteger(spool.id) || spool.archived || !spool.filament) throw new Error('Expected an active Spoolman roll with filament data.');
  let record;
  try {
    const raw = spool.extra?.[key];
    if (raw != null) {
      const text = JSON.parse(raw);
      if (text != null) {
        if (typeof text !== 'string') throw new TypeError('Expected Spoolman text.');
        record = JSON.parse(text);
        if (!record || typeof record !== 'object' || Array.isArray(record)) throw new TypeError('Expected a roll record.');
      }
    }
  } catch {
    throw new Error(`Spool #${spool.id} has unreadable tested parameters.`);
  }
  if (record) {
    if (record.version !== 1 || record.printer !== 'COREONE_INDX' || record.nozzle_diameter !== 0.4 ||
        record.high_flow !== true || !record.values || Array.isArray(record.values) || typeof record.values !== 'object') {
      throw new Error(`Spool #${spool.id} has overrides for a different printer or unsupported format.`);
    }
    for (const [name, value] of Object.entries(record.values)) {
      if (!Object.hasOwn(limits, name)) throw new Error(`Spool #${spool.id} has an unsupported parameter: ${name}.`);
      const [minimum, maximum, whole] = limits[name];
      if (!Number.isFinite(value) || value < minimum || value > maximum || (whole && !Number.isInteger(value)) ||
          (name === 'filament_max_volumetric_speed' && value === 0)) {
        throw new Error(`Spool #${spool.id} has an invalid value for ${name}.`);
      }
    }
  }
  const buildPlate = typeof record?.build_plate === 'string' ? record.build_plate.replace(/\p{Cc}+/gu, ' ').trim() : '';
  return { id: spool.id, name: spool.filament.name ?? '', type: spool.filament.material,
    values: record?.values ?? {}, buildPlate: buildPlate || null, updatedAt: record?.updated_at ?? null };
}

async function fetchRoll(base, id) {
  if (!Number.isSafeInteger(id) || id < 1) throw new Error('Choose a positive Spoolman roll ID.');
  if (!base) throw new Error('Set SPOOLMAN_URL or pass --spoolman-url to read tested roll parameters.');
  const server = new URL(base);
  const local = ['localhost', '127.0.0.1', '[::1]'].includes(server.hostname);
  if (server.username || server.password || server.search || server.hash ||
      (server.protocol !== 'https:' && !(server.protocol === 'http:' && local))) {
    throw new Error('Use an HTTPS Spoolman address or an HTTP loopback address.');
  }
  const endpoint = new URL(server);
  endpoint.pathname = server.pathname.replace(/\/$/, '') + `/api/v1/spool/${id}`;
  const token = process.env.SPOOLMAN_API_TOKEN;
  const headers = token ? { Authorization: 'Bearer ' + token } : {};
  const response = await fetch(endpoint, { headers, redirect: 'error', signal: AbortSignal.timeout(8000) });
  if (!response.ok) throw new Error(`Could not read Spoolman roll #${id} (HTTP ${response.status}).`);
  const roll = decodeRoll(await response.json());
  if (roll.id !== id) throw new Error(`Spoolman returned a different roll for #${id}.`);
  return roll;
}

function rollIds(config) {
  if (config.rolls === undefined) return [];
  if (!config.rolls || Array.isArray(config.rolls) || typeof config.rolls !== 'object') throw new Error('config.rolls must map physical tool numbers to Spoolman IDs.');
  const entries = Object.entries(config.rolls);
  for (const [tool, id] of entries) {
    if (!/^[1-8]$/.test(tool) || !Number.isSafeInteger(id) || id < 1) throw new Error('config.rolls must map tools 1–8 to positive Spoolman IDs.');
  }
  if (new Set(entries.map(([, id]) => id)).size !== entries.length) throw new Error('A physical roll can only be selected for one tool.');
  return entries;
}

function appliedValues(roll, preset, filamentSettings) {
  const type = (value) => {
    const upper = String(value ?? '').trim().toUpperCase();
    if (/^(TPU|TPE)(?:[\s_-]|\d|$)/.test(upper)) return 'FLEX';
    const family = upper.match(/^(PLA|PETG|ASA|ABS|PC|PA|PVA|BVOH)(?:[\s_+\-]|\d|$)/);
    return family ? family[1] : upper;
  };
  if (!type(roll.type) || type(roll.type) !== type(preset.type)) {
    throw new Error(`Spool #${roll.id} is ${roll.type || 'an unknown material'}. Choose a compatible base preset for its tool.`);
  }
  for (const name of Object.keys(roll.values)) {
    if (!Object.hasOwn(preset.filament, name) || !Array.isArray(filamentSettings[name])) {
      throw new Error(`The selected preset does not support ${name} for spool #${roll.id}.`);
    }
  }
  return roll.values;
}

function profileYAML(roll, preset, filamentSettings) {
  const values = appliedValues(roll, preset, filamentSettings);
  if (!Object.keys(values).length) throw new Error(`Spool #${roll.id} has no tested parameters to export.`);
  const parent = preset.material.root_id;
  if (typeof parent !== 'string' || !parent) throw new Error('The base preset is missing its native filament name.');
  const name = parent + ` - Roll ${roll.id} - INDX 0.4 HF`;
  return [
    'kind: filament', `id: ${randomUUID()}`, `name: ${JSON.stringify(name)}`,
    'inherits:', `- ${JSON.stringify(parent)}`,
    'condition: printer.base_model == "COREONE_INDX" and tool.nozzle_diameter == 0.4 and tool.nozzle_high_flow',
    'values:', ...Object.entries(values).map(([key, value]) => `  ${key}: ${value}`), ''
  ].join('\n');
}

function changedSettings(values, baseSettings) {
  const changes = [];
  for (const [setting, [label, unit]] of Object.entries(parameterLabels)) {
    if (!Object.hasOwn(values, setting) || values[setting] === baseSettings[setting]) continue;
    changes.push({ setting, label, unit, from: baseSettings[setting], to: values[setting] });
  }
  return changes;
}

function preview(profiles, rollOverrides) {
  const blocks = profiles.flatMap((preset, index) => {
    if (!preset) return [];
    const tool = index + 1;
    const roll = rollOverrides.find(entry => entry.tool === tool);
    const heading = roll ? `T${tool} · Spool #${roll.spool}${roll.filament ? ' · ' + roll.filament : ''}` : `T${tool} · Base preset only`;
    const lines = [heading, `  Base preset: ${preset.material.name}`];
    if (roll?.buildPlate) lines.push(`  Tested on build plate: ${roll.buildPlate}`);
    if (roll?.changes.length) {
      for (const { label, from, to, unit } of roll.changes) {
        lines.push(`  ${label}: ${from ?? 'unset'} → ${to} ${unit}`);
      }
    } else if (roll) {
      lines.push('  All settings match the base preset.');
    }
    return [lines.join('\n')];
  });
  return blocks.join('\n\n');
}

module.exports = { decodeRoll, fetchRoll, rollIds, appliedValues, profileYAML, changedSettings, preview };
