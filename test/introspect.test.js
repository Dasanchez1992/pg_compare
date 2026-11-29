'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const net = require('node:net');

const { introspect } = require('../electron/core/introspect');

/**
 * Servidor PostgreSQL mínimo: acepta el arranque sin contraseña y corta la
 * conexión en cuanto recibe la primera consulta, como hace un servidor que se
 * reinicia o un firewall que mata la sesión.
 */
function startDroppingServer() {
  const server = net.createServer((socket) => {
    let started = false;
    socket.on('data', () => {
      if (!started) {
        started = true;
        const authOk = Buffer.from([0x52, 0, 0, 0, 8, 0, 0, 0, 0]);   // 'R' AuthenticationOk
        const ready = Buffer.from([0x5a, 0, 0, 0, 5, 0x49]);          // 'Z' ReadyForQuery (I)
        socket.write(Buffer.concat([authOk, ready]));
        return;
      }
      socket.destroy();
    });
    socket.on('error', () => {});
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server)));
}

test('una conexión cortada a mitad de lectura se informa como error y no tumba el proceso', async () => {
  const server = await startDroppingServer();
  const uncaught = [];
  const onUncaught = (err) => uncaught.push(err);
  process.on('uncaughtException', onUncaught);
  try {
    await assert.rejects(
      introspect({
        host: '127.0.0.1',
        port: server.address().port,
        dbname: 'x',
        user: 'x',
      }),
      /Connection terminated unexpectedly/,
    );
    // Da tiempo a que se emitan los eventos pendientes del cliente.
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.deepEqual(uncaught, []);
  } finally {
    process.off('uncaughtException', onUncaught);
    server.close();
  }
});
