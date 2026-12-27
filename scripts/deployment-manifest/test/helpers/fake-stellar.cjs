// Stands in for the `stellar` and `cargo` binaries. The ledger is the JSON file at
// FAKE_LEDGER, which the test's RPC server reads too. Loaded with `node --require`,
// so in a node process that was not started as one of those binaries it does nothing,
// except crash the CLI where FAKE_CRASH says to.
const { createHash } = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

function contractStrkey(payload) {
  const body = [2 << 3, ...payload];
  let crc = 0;
  for (const byte of body) {
    crc ^= byte << 8;
    for (let i = 0; i < 8; i++) crc = (crc & 0x8000 ? (crc << 1) ^ 0x1021 : crc << 1) & 0xffff;
  }
  const bits = [...body, crc & 0xff, crc >> 8].map((b) => b.toString(2).padStart(8, '0')).join('');
  return bits
    .match(/.{5}/g)
    .map((b) => ALPHABET[parseInt(b, 2)])
    .join('');
}

function main(args) {
  const flag = (name) => args[args.indexOf(name) + 1];
  const command = args.join(' ');
  if (command.startsWith('build ')) {
    const out = path.join('target', 'wasm32-unknown-unknown', 'release');
    fs.mkdirSync(out, { recursive: true });
    for (const crate of [
      'stealth-announcer',
      'stealth-registry',
      'stealth-sender',
      'wraith-names',
    ]) {
      const wasm = path.join(out, `${crate.replace(/-/g, '_')}.wasm`);
      fs.copyFileSync(path.join(crate, 'src', 'lib.rs'), wasm);
    }
    return;
  }
  if (command.startsWith('contract optimize ')) {
    fs.copyFileSync(flag('--wasm'), flag('--wasm-out'));
    return;
  }

  const ledger = JSON.parse(fs.readFileSync(process.env.FAKE_LEDGER, 'utf8'));
  const save = () => fs.writeFileSync(process.env.FAKE_LEDGER, JSON.stringify(ledger));
  const idFor = (salt) =>
    contractStrkey(createHash('sha256').update(`${ledger.deployer}:${salt}`).digest());

  if (command.startsWith('keys address ')) {
    console.log(ledger.deployer);
  } else if (command.startsWith('contract id wasm ')) {
    console.log(idFor(flag('--salt')));
  } else if (command.startsWith('contract deploy ')) {
    if (ledger.failDeployAt === ledger.deploys) throw new Error('deploy: connection lost');
    const id = idFor(flag('--salt'));
    if (ledger.contracts[id]) throw new Error(`contract ${id} already exists`);
    const wasm = fs.readFileSync(flag('--wasm'));
    ledger.contracts[id] = { wasmHash: createHash('sha256').update(wasm).digest('hex') };
    ledger.deploys++;
    save();
    console.log(id);
  } else if (command.startsWith('contract invoke ')) {
    if (ledger.failInit) throw new Error('init: connection lost');
    const sender = ledger.contracts[flag('--id')];
    if (sender.announcer) throw new Error('AlreadyInitialized');
    sender.announcer = flag('--announcer');
    sender.admin = flag('--admin');
    ledger.inits++;
    save();
  } else {
    throw new Error(`unexpected command: ${command}`);
  }
}

// FAKE_CRASH={path,text}: the CLI dies as it is about to write `text` to a file ending in `path`,
// or to rename that file to a name containing `text`.
if (process.env.FAKE_CRASH) {
  const crash = JSON.parse(process.env.FAKE_CRASH);
  const { writeFileSync, renameSync } = fs;
  const dieAt = (file, text) => {
    const target = String(file).split(path.sep).join('/');
    if (target.endsWith(crash.path) && String(text).includes(crash.text)) process.exit(137);
  };
  fs.writeFileSync = (file, data, ...options) => {
    dieAt(file, data);
    return writeFileSync(file, data, ...options);
  };
  fs.renameSync = (from, to) => {
    dieAt(from, to);
    return renameSync(from, to);
  };
}

const rawArgs = process.argv.slice(1);
const args =
  rawArgs[0] && path.resolve(rawArgs[0]) === path.resolve(__filename) ? rawArgs.slice(1) : rawArgs;
const [first, ...rest] = args;
if (first === '--version' && process.env.FAKE_TOOL === 'rustc') {
  console.log(`rustc ${process.env.FAKE_RUSTC_VERSION ?? '1.98.1'} (fixture)`);
  process.exit(0);
}
if (first === '--version' && process.env.FAKE_TOOL === 'stellar') {
  console.log(`stellar ${process.env.FAKE_STELLAR_VERSION ?? '26.1.0'} (fixture)`);
  process.exit(0);
}
const command = first && path.basename(first);
if (['keys', 'contract', 'build'].includes(command)) {
  try {
    main([command, ...rest]);
    process.exit(0);
  } catch (err) {
    console.error(err.message);
    process.exit(1);
  }
}
