'use strict';

// WebSockets reais e o tratador de mensagens de producao do server.js, com sessoes
// autenticadas isoladas no lugar de conta/banco. Nenhum servico de producao e contatado.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { once } = require('node:events');
const { WebSocket, WebSocketServer } = require('ws');
const createBasketball = require('./basketball');

const GYM = { x: 180224, y: 81920, w: 736, h: 528 };

async function fixture() {
  const source = fs.readFileSync(path.join(__dirname, 'server.js'), 'utf8');
  const start = source.indexOf("  ws.on('message', d => {");
  const end = source.indexOf("  ws.on('close',", start);
  assert.ok(start >= 0 && end > start, 'tratador WebSocket de producao nao encontrado');
  const handler = source.slice(start, end);
  const helperStart = source.indexOf('const AN_DIR =');
  const helperEnd = source.indexOf('setInterval(', helperStart);
  const { pstate, normAn } = vm.runInNewContext(source.slice(helperStart, helperEnd) + '\n({pstate,normAn});');
  const gymLine = source.split('\n').find(line => line.startsWith('const GYM ='));
  assert.ok(gymLine, 'constante GYM nao encontrada no server.js');
  assert.deepEqual(JSON.parse(JSON.stringify(vm.runInNewContext('(' + gymLine.replace('const GYM =', '').replace(/;\s*$/, '') + ')'))), GYM,
    'GYM do server.js mudou: atualize este teste e a quadra juntos');
  const players = new Map();
  const contexts = new Map();
  const server = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  await once(server, 'listening');
  const send = (ws, data) => { if (ws.readyState === 1) ws.send(typeof data === 'string' ? data : JSON.stringify(data)); };
  const basketball = createBasketball({ players, send, viewPlayer: pstate, interior: true,
    court: { x: GYM.x + 32, y: GYM.y + 32, w: 448, h: 288 },
    canEnter: p => !!p.in && p.ix >= GYM.x && p.ix < GYM.x + GYM.w && p.iy >= GYM.y && p.iy < GYM.y + GYM.h,
    conflict: () => false, authorized: p => p.allowed });
  const sameLine = source.split('\n').find(line => line.startsWith('const othersSame ='));
  let nextId = 1;
  server.on('connection', ws => {
    const id = nextId++;
    ws.pid = id;
    const p = { id, ws, x: 6704 + id, y: 17104, nm: 'Player ' + id, an: 'Idle_Down',
      hp: 60, hm: 60, ok: 1, allowed: true, uh: 'isolated-test-session', economyClient: true, al: 1 };
    players.set(id, p);
    const context = vm.createContext({ dungeon: { correct() {}, handle() {} }, ws, p, id, basketball,
      football: { has: () => false, handle() { throw new Error('basquete chegou ao futebol'); } },
      ctf: { has: () => false, handle() {} }, sendTo: send, normAn,
      P: players, wss: server, pstate, Date, console, SPAR_QUEUE: [], PFC: new Map(),
      others: (sender, data) => { for (const q of players.values()) if (q.id !== sender) send(q.ws, data); },
      num: (v, lo, hi) => Math.max(lo, Math.min(hi, +v || 0)),
      economicSession: () => false, electHost() {},
      requestSpar() { throw new Error('basquete chegou ao Spar'); },
      parties: { handle() {} }
    });
    vm.runInContext(sameLine + '\n' + handler, context);
    contexts.set(id, context);
    ws.on('close', () => { basketball.disconnect(id); players.delete(id); contexts.delete(id); });
    send(ws, { t: 'id', id, v: 3, economy: 1 });
  });
  const timer = setInterval(() => basketball.tick(), 50);
  const clients = [];
  async function connect(inGym = true) {
    const ws = new WebSocket('ws://127.0.0.1:' + server.address().port);
    const messages = [];
    ws.on('message', bytes => messages.push(JSON.parse(bytes)));
    clients.push(ws);
    await once(ws, 'open');
    await waitFor(() => messages.find(m => m.t === 'id'));
    const id = messages.find(m => m.t === 'id').id;
    const p = players.get(id);
    if (inGym) {
      p.in = 1; p.ix = GYM.x + 60 + id * 10; p.iy = GYM.y + 100; p.ia = 'Idle_Down';
      p.il = { x: p.ix, y: p.iy, f: 'Down', r: null };
    }
    return { ws, messages, id, send: data => ws.send(JSON.stringify(data)),
      last: op => messages.findLast(m => m.t === 'basketball' && m.op === op) };
  }
  return { players, basketball, contexts, connect,
    async close() {
      clearInterval(timer);
      for (const ws of clients) ws.terminate();
      for (const ws of server.clients) ws.terminate();
      await new Promise(resolve => server.close(resolve));
    }
  };
}

async function waitFor(predicate, timeout = 20000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    const value = predicate();
    if (value) return value;
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  throw new Error('Tempo esgotado esperando o estado multiplayer');
}

test('roteamento de producao: dois clientes reais entram, jogam e saem; fora da quadra e recusado', { timeout: 40000 }, async t => {
  const f = await fixture();
  t.after(() => f.close());
  const blue = await f.connect();
  const red = await f.connect();
  const outsider = await f.connect(false);

  outsider.send({ t: 'basketball', op: 'create', version: 2, name: 'Fora', size: 1, duration: 120, team: 0 });
  await waitFor(() => outsider.last('error'), 2000);
  assert.equal(f.basketball.has(f.players.get(outsider.id)), false, 'jogador fora da quadra criou sala');

  // Sala privada 1v1: o anfitrião cria, o adversário entra com a senha e o anfitrião inicia.
  blue.send({ t: 'basketball', op: 'create', version: 2, name: 'Integracao', size: 1, duration: 120, team: 0, password: 'abc' });
  const roomId = (await waitFor(() => blue.last('lobby')?.room, 2000)).id;
  red.send({ t: 'basketball', op: 'join', version: 2, room: roomId, team: 1, password: 'errada' });
  await waitFor(() => red.last('error'), 2000);
  red.send({ t: 'basketball', op: 'join', version: 2, room: roomId, team: 1, password: 'abc' });
  await waitFor(() => red.last('lobby')?.room, 2000);
  blue.send({ t: 'basketball', op: 'start' });
  await waitFor(() => blue.last('state')?.phase === 'playing' && red.last('state')?.phase === 'playing');
  assert.equal(red.last('state').match, blue.last('state').match);
  assert.equal(outsider.last('state'), undefined, 'quem esta fora recebeu o estado da partida privada');

  // Pacote legado de posicao e comandos forjados nao passam por cima do servidor.
  const bp = f.players.get(blue.id);
  const before = { ix: bp.ix, iy: bp.iy, x: bp.x, y: bp.y };
  blue.send({ t: 'u', x: -999999, y: -999999 });
  blue.send({ t: 'basketball', op: 'score', score: [999, 0] });
  await new Promise(resolve => setTimeout(resolve, 150));
  assert.equal(bp.x, before.x, 'pacote legado moveu a porta de entrada');
  assert.equal(bp.y, before.y);
  assert.deepEqual(blue.last('state').score, [0, 0]);

  // Movimento autoritativo: o servidor move o jogador e o estado chega aos dois clientes.
  const startX = bp.ix;
  for (let seq = 1; seq <= 6; seq++) {
    const s = blue.last('state');
    blue.send({ t: 'basketball', op: 'move', dx: 1, dy: 0, seq, match: s.match, round: s.round });
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  await waitFor(() => bp.ix !== startX, 2000);
  assert.ok(bp.ix >= GYM.x && bp.ix <= GYM.x + GYM.w, 'jogador saiu do ginasio');

  // Sair devolve o ponto e o adversario vence por abandono.
  blue.send({ t: 'basketball', op: 'leave' });
  await waitFor(() => blue.last('end'));
  assert.equal(typeof blue.last('end').ix, 'number');
  assert.equal(typeof blue.last('end').iy, 'number');
  assert.equal(bp.x, before.x, 'a porta de entrada mudou');
  await waitFor(() => red.last('state')?.phase === 'finished' || red.last('end'));
  const redEnd = red.last('end') || red.last('state');
  assert.equal(redEnd.winner, 1);
});
