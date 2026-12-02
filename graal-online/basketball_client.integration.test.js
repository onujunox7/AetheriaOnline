'use strict';

// Cliente nativo do Godot (headless) contra o tratador de mensagens real do server.js.
// Cenário (salas): a sala 1 já joga (4 x 2) e a sala 2 é privada (senha abc). O Godot entra no ginásio, vê as duas na lista,
// assiste à sala 1, erra e acerta a senha da sala 2, entra na sala de espera, joga a partida, vê a bola e o placar (2 x 3) e sai.
// Pré-requisito: Godot 4.7.2 em C:/Users/Junior/Downloads/Godot_v4.7.2-stable_win64.exe/.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const { once } = require('node:events');
const { spawn } = require('node:child_process');
const { WebSocket, WebSocketServer } = require('ws');
const createBasketball = require('./basketball');

const GYM = { x: 180224, y: 81920, w: 736, h: 528 };
const GODOT = 'C:/Users/Junior/Downloads/Godot_v4.7.2-stable_win64.exe/Godot_v4.7.2-stable_win64.exe';
const PROJECT = path.resolve(__dirname, '../../../Aetheriav1/graal-godot');
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

async function waitFor(predicate, timeout = 30000, label = 'condição') {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    const value = predicate();
    if (value) return value;
    await sleep(20);
  }
  throw new Error('Tempo esgotado esperando: ' + label);
}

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
  const server = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  await once(server, 'listening');
  const send = (ws, data) => { if (ws.readyState === 1) ws.send(typeof data === 'string' ? data : JSON.stringify(data)); };
  const basketball = createBasketball({ players, send, viewPlayer: pstate, interior: true,
    court: { x: GYM.x + 32, y: GYM.y + 32, w: 448, h: 288 },
    canEnter: p => !!p.in && p.ix >= GYM.x && p.ix < GYM.x + GYM.w && p.iy >= GYM.y && p.iy < GYM.y + GYM.h,
    conflict: () => false, authorized: p => p.allowed });
  const sameLine = source.split('\n').filter(line => line.startsWith('const sparSpace =') || line.startsWith('const sameVisibleSpace =') || line.startsWith('const othersSame =')).join('\n');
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
      economicSession: () => false, electHost() {}, balloonMode: () => 0,
      requestSpar() { throw new Error('basquete chegou ao Spar'); },
      parties: { handle() {} }
    });
    vm.runInContext(sameLine + '\n' + handler, context);
    ws.on('close', () => { basketball.disconnect(id); players.delete(id); });
    send(ws, { t: 'id', id, v: 3, economy: 1 });
  });
  const timer = setInterval(() => basketball.tick(), 50);
  const clients = [];
  async function connect() {
    const ws = new WebSocket('ws://127.0.0.1:' + server.address().port);
    const messages = [];
    ws.on('message', bytes => messages.push(JSON.parse(bytes)));
    clients.push(ws);
    await once(ws, 'open');
    await waitFor(() => messages.find(m => m.t === 'id'), 5000, 'id do bot');
    const id = messages.find(m => m.t === 'id').id;
    const p = players.get(id);
    p.in = 1; p.ix = GYM.x + 60 + id * 10; p.iy = GYM.y + 100; p.ia = 'Idle_Down';
    p.il = { x: p.ix, y: p.iy, f: 'Down', r: null };
    return { ws, messages, id, send: data => ws.send(JSON.stringify(data)),
      last: op => messages.findLast(m => m.t === 'basketball' && m.op === op) };
  }
  return { players, basketball, connect, port: server.address().port,
    async close() {
      clearInterval(timer);
      for (const ws of clients) ws.terminate();
      for (const ws of server.clients) ws.terminate();
      await new Promise(resolve => server.close(resolve));
    }
  };
}

test('cliente Godot nativo com salas: lista, assistir, senha, sala de espera, partida e saída',
  { timeout: 150000 }, async t => {
    const f = await fixture();
    let child;
    t.after(async () => { if (child && child.exitCode === null) child.kill(); await f.close(); });
    const say = (client, data) => client.send({ t: 'basketball', ...data });

    // Sala 1 (1v1, pública): os bots 1 e 2 jogam com placar 4 x 2.
    const a = await f.connect();
    const b = await f.connect();
    const c = await f.connect();
    say(a, { op: 'create', version: 2, name: 'Sala dos bots', size: 1, duration: 120, team: 0 });
    const room1 = (await waitFor(() => a.last('lobby')?.room, 5000, 'sala 1 criada')).id;
    say(b, { op: 'join', version: 2, room: room1, team: 1 });
    await waitFor(() => b.last('lobby')?.room, 5000, 'bot 2 entrou na sala 1');
    say(a, { op: 'start' });
    await waitFor(() => a.last('state')?.phase === 'playing', 30000, 'início da partida da sala 1');
    const first = f.basketball.matchOf(f.players.get(a.id));
    first.score[0] = 4;
    first.score[1] = 2;

    // Sala 2 (2v2, privada com senha "abc"): o bot 3 é o anfitrião e fica no time 1; o Godot (id 4) entra no time 0.
    say(c, { op: 'create', version: 2, name: 'Sala privada', size: 2, duration: 120, team: 1, password: 'abc' });
    await waitFor(() => c.last('lobby')?.room, 5000, 'sala 2 criada');
    assert.equal(c.last('lobby').room.lock, true);

    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bb-godot-'));
    const out = fs.openSync(path.join(dir, 'out.log'), 'w');
    const err = fs.openSync(path.join(dir, 'err.log'), 'w');
    child = spawn(GODOT, ['--headless', '--path', PROJECT, 'res://tests/basketball_network_check.tscn', '--quit-after', '20000', '--',
      `--fixture=ws://127.0.0.1:${f.port}`],
    { windowsHide: true, stdio: ['ignore', out, err],
      env: { ...process.env, APPDATA: path.join(dir, 'appdata'), LOCALAPPDATA: path.join(dir, 'localappdata') } });
    const exited = new Promise((resolve, reject) => { child.on('exit', resolve); child.on('error', reject); });
    const killer = setTimeout(() => child.kill(), 120000);
    // O fixture só roda o tratador de mensagens: o servidor de verdade põe o cliente dentro do ginásio pelo 'u' do interior.
    // Aqui marcamos o jogador do Godot (id 4) como dentro da quadra, fora de partida, como o servidor faria.
    const gymTimer = setInterval(() => {
      const gp = f.players.get(4);
      if (!gp || gp.in || gp.football) return;
      gp.in = 1; gp.ix = GYM.x + 120; gp.iy = GYM.y + 100; gp.ia = 'Idle_Down';
      gp.il = { x: gp.ix, y: gp.iy, f: 'Down', r: null };
    }, 100);
    t.after(() => clearInterval(gymTimer));

    // Quando o Godot entra na sala 2 (senha certa), ele confere a sala de espera e troca de time (1 e de volta ao 0).
    // Só depois de ver o Godot de volta no time 0 o anfitrião inicia a partida do time 0 (Godot) contra o time 1.
    const godot = await waitFor(() => { const p = f.players.get(4); return p && f.basketball.has(p) ? p : null; }, 60000, 'Godot na sala 2');
    assert.equal(f.basketball.roomOf(godot).id, c.last('lobby').room.id);
    assert.equal(f.basketball.roomOf(godot).members.size, 2);
    const teamOfGodot = () => f.basketball.roomOf(godot)?.members.get(4)?.team;
    await waitFor(() => teamOfGodot() === 1, 30000, 'Godot trocou para o time 1');
    await waitFor(() => teamOfGodot() === 0, 30000, 'Godot voltou ao time 0');
    say(c, { op: 'start' });
    await waitFor(() => { const m = f.basketball.matchOf(godot); return m && m.phase === 'playing' ? m : null; }, 60000, 'partida do Godot em andamento');
    await sleep(3500);   // dá tempo de o cliente andar e conferir a bola
    const second = f.basketball.matchOf(godot);
    assert.ok(second && second !== first, 'a segunda partida deveria ser outra');
    assert.notEqual(second.room.id, first.room.id, 'as partidas deveriam ser de salas diferentes');
    second.score[0] = 2;
    second.score[1] = 3;

    const code = await exited;
    clearTimeout(killer);
    fs.closeSync(out);
    fs.closeSync(err);
    const stdout = fs.readFileSync(path.join(dir, 'out.log'), 'utf8');
    const stderr = fs.readFileSync(path.join(dir, 'err.log'), 'utf8');
    assert.equal(code, 0, stdout + '\n' + stderr.slice(0, 3000));
    assert.match(stdout, /BASKETBALL_CLIENT_CHECK checks=\d+ failures=0/);
    assert.doesNotMatch(stderr, /SCRIPT ERROR|Parse Error/);
    console.log(stdout.match(/BASKETBALL_CLIENT_CHECK[^\r\n]+/)[0]);
  });
