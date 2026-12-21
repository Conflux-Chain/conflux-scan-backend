#!/usr/bin/env node

const path = require('path');
const yaml = require('yamljs');

const documentDir = path.resolve(__dirname, '../document');
const files = [
  'open-api.yaml',
  'espace-open-api.yaml',
  'evm-open-api.yaml',
];
const expectedSchemes = {
  ApiKeyQuery: {type: 'apiKey', in: 'query', name: 'apiKey'},
  ApiKeyHeader: {type: 'apiKey', in: 'header', name: 'apiKey'},
};

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

function validate(file) {
  const filename = path.join(documentDir, file);
  const spec = yaml.load(filename);
  assert(spec && typeof spec === 'object', `${file}: document must be an object`);

  const schemes = spec.components && spec.components.securitySchemes;
  assert(schemes && typeof schemes === 'object', `${file}: components.securitySchemes is required`);

  for (const [name, expected] of Object.entries(expectedSchemes)) {
    const scheme = schemes[name];
    assert(scheme, `${file}: missing security scheme ${name}`);
    for (const [key, value] of Object.entries(expected)) {
      assert(scheme[key] === value, `${file}: ${name}.${key} must be ${value}`);
    }
  }

  for (const requirement of spec.security || []) {
    for (const name of Object.keys(requirement)) {
      assert(schemes[name], `${file}: security references undefined scheme ${name}`);
    }
  }
}

for (const file of files) validate(file);
console.log(`Validated ${files.length} OpenAPI contracts and API key security schemes.`);
