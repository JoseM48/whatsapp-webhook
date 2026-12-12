'use strict';

// CASO-0776 tarea 6 (12-dic-2026): el TEXTO de las instrucciones de Cami vive en archivos propios de solo texto (este directorio),
// separado del codigo que valida y manda el mensaje (writer.js). Asi lo que se le ensena a Cami puede salir por el nivel A de la puerta del
// auditor (solo estos .txt), y el codigo sigue por B. El texto cargado es IDENTICO byte a byte al de las constantes que habia en writer.js
// (prueba: test/instrucciones-bytes-identicos.test.js, con el SHA-256 de cada una).
// Se leen UNA vez al arrancar, en UTF-8; los saltos CRLF se normalizan a LF como hace JavaScript con una plantilla de texto.

const fs = require('node:fs');
const path = require('node:path');

const leer = (nombre) => fs.readFileSync(path.join(__dirname, nombre), 'utf8').replace(/\r\n/g, '\n');

const WRITER_SYSTEM_PROMPT = leer('writer_system.txt');
const REESCRITURA_SYSTEM = leer('reescritura_system.txt');

module.exports = { WRITER_SYSTEM_PROMPT, REESCRITURA_SYSTEM };
