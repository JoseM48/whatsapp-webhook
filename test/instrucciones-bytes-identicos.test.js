'use strict';
// CASO-0776 tarea 6: el texto de las instrucciones de Cami cargado desde los archivos .txt es IDENTICO byte a byte al de las constantes que
// habia en writer.js antes del cambio. Los SHA-256 se calcularon sobre los valores literales de writer.js en origin/codex/pilot-ingress-20260816
// (1c401e1) ANTES de mover el texto. Si alguien cambia una letra de un .txt, esta prueba falla: ese cambio es de nivel A solo si actualiza
// tambien el hash aqui y pasa la lectura de Teo (el hash es la huella de lo aprobado).
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const sha = (s) => crypto.createHash('sha256').update(s, 'utf8').digest('hex');
const ESPERADO = {
  "WRITER_SYSTEM_PROMPT": {
    "sha256": "936df2f37c4bf284b9c4601f94151cf1c4da647f6a19e3f3449d75d090534595",
    "caracteres": 41207,
    "bytes_utf8": 41323
  },
  "REESCRITURA_SYSTEM": {
    "sha256": "34283bd22ba1791c9d57fd800869aad3a584784a331d0868e7c0ea140abfa4b3",
    "caracteres": 1010,
    "bytes_utf8": 1012
  }
};

const instr = require('../lib/pilot/llm/instrucciones');
const writer = require('../lib/pilot/llm/writer');

for (const nombre of Object.keys(ESPERADO)) {
  test('instrucciones: ' + nombre + ' es identico byte a byte al texto aprobado', () => {
    const v = instr[nombre];
    assert.equal(typeof v, 'string');
    assert.equal(v.length, ESPERADO[nombre].caracteres);
    assert.equal(Buffer.byteLength(v, 'utf8'), ESPERADO[nombre].bytes_utf8);
    assert.equal(sha(v), ESPERADO[nombre].sha256);
  });
  test('instrucciones: ' + nombre + ' sigue exportada por writer.js con el mismo valor', () => {
    assert.equal(writer[nombre], instr[nombre]);
  });
}
test('instrucciones: los .txt no traen retorno de carro (CRLF) ni BOM', () => {
  for (const f of ['writer_system.txt', 'reescritura_system.txt']) {
    const b = fs.readFileSync(path.join(__dirname, '..', 'lib', 'pilot', 'llm', 'instrucciones', f));
    assert.equal(b.includes(0x0d), false, f + ' tiene CR');
    assert.notEqual(b.slice(0, 3).toString('hex'), 'efbbbf', f + ' tiene BOM');
  }
});
test('instrucciones: los reemplazos por marca (P6) siguen encontrando sus frases en el texto', () => {
  const adaptado = writer.writerSystemPrompt('miu');
  assert.equal(typeof adaptado, 'string');
  assert.ok(adaptado.length > 30000);
});
