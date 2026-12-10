import dotenv from 'dotenv';
import { fileURLToPath } from 'url';
import { exec } from 'child_process';
import os from 'os';
import path from 'path';
import fs from 'fs';
import { initializeApp } from 'firebase/app';
import { getAuth, signInWithEmailAndPassword } from 'firebase/auth';
import {
  getDatabase,
  ref,
  update,
  onValue,
  onChildAdded,
  onDisconnect,
  serverTimestamp
} from 'firebase/database';

dotenv.config({ path: fileURLToPath(new URL('.env', import.meta.url)) });

const firebaseConfig = {
  apiKey: process.env.FIREBASE_API_KEY,
  authDomain: process.env.FIREBASE_AUTH_DOMAIN,
  databaseURL: process.env.FIREBASE_DATABASE_URL,
  projectId: process.env.FIREBASE_PROJECT_ID
};

if (!firebaseConfig.apiKey || !firebaseConfig.databaseURL) {
  console.error('[ERROR] Lengkapi file .env terlebih dahulu!');
  process.exit(1);
}

const app = initializeApp(firebaseConfig);
const auth = getAuth(app);
const db = getDatabase(app);

let currentDir = process.env.HOME || process.cwd();
const statusRef = ref(db, 'vps/status');
const commandsRef = ref(db, 'vps/commands');
const connectedRef = ref(db, '.info/connected');

function getSystemStats(isOnline = true) {
  const totalMem = os.totalmem();
  const freeMem = os.freemem();
  const usedMem = totalMem - freeMem;

  return {
    online: isOnline,
    hostname: os.hostname(),
    platform: `${os.platform()} (${os.arch()})`,
    cpuCores: os.cpus().length,
    ramTotalMB: Math.round(totalMem / 1024 / 1024),
    ramUsedMB: Math.round(usedMem / 1024 / 1024),
    ramPercent: Math.round((usedMem / totalMem) * 100),
    uptimeSec: Math.floor(os.uptime()),
    cwd: currentDir,
    lastSeen: serverTimestamp()
  };
}

function handleCommand(cmdId, cmdData) {
  const rawCmd = (cmdData.cmd || '').trim();
  const cmdItemRef = ref(db, `vps/commands/${cmdId}`);

  if (!rawCmd) {
    return update(cmdItemRef, {
      status: 'error',
      output: 'Perintah kosong.',
      finishedAt: Date.now()
    });
  }

  update(cmdItemRef, { status: 'running' });

  if (rawCmd === 'cd' || rawCmd.startsWith('cd ')) {
    let target = rawCmd.slice(2).trim().replace(/^["']|["']$/g, '');
    if (!target || target === '~') {
      target = process.env.HOME || '/';
    } else if (target.startsWith('~/')) {
      target = path.join(process.env.HOME || '/', target.slice(2));
    }

    const resolved = path.resolve(currentDir, target);
    if (fs.existsSync(resolved) && fs.statSync(resolved).isDirectory()) {
      currentDir = resolved;
      update(statusRef, { cwd: currentDir });
      return update(cmdItemRef, {
        status: 'done',
        output: `Direktori aktif: ${currentDir}`,
        cwd: currentDir,
        finishedAt: Date.now()
      });
    } else {
      return update(cmdItemRef, {
        status: 'error',
        output: `cd: direktori tidak ditemukan: ${resolved}`,
        cwd: currentDir,
        finishedAt: Date.now()
      });
    }
  }

  exec(
    rawCmd,
    {
      cwd: currentDir,
      timeout: 30000,
      maxBuffer: 1024 * 1024
    },
    (error, stdout, stderr) => {
      let combined = '';
      if (stdout) combined += stdout;
      if (stderr) combined += (combined ? '\n' : '') + stderr;
      if (error && !combined) combined = error.message;
      if (!combined) combined = '(Selesai tanpa output)';

      if (combined.length > 15000) {
        combined = combined.slice(0, 15000) + '\n... [Output dipotong karena terlalu panjang]';
      }

      update(cmdItemRef, {
        status: error ? 'error' : 'done',
        output: combined,
        cwd: currentDir,
        finishedAt: Date.now()
      });
    }
  );
}

async function startAgent() {
  try {
    console.log('[VPS] Login ke Firebase...');
    await signInWithEmailAndPassword(
      auth,
      process.env.ADMIN_EMAIL,
      process.env.ADMIN_PASSWORD
    );
    console.log('[VPS] Login berhasil! Menghubungkan Termux Agent...');

    onValue(connectedRef, async (snap) => {
      if (snap.val() === true) {
        await onDisconnect(statusRef).update({
          online: false,
          lastSeen: serverTimestamp()
        });
        await update(statusRef, getSystemStats(true));
        console.log('[VPS] ONLINE & siap menerima perintah dari GitHub Pages.');
      }
    });

    setInterval(() => {
      update(statusRef, getSystemStats(true)).catch(() => {});
    }, 5000);

    onChildAdded(commandsRef, (snapshot) => {
      const data = snapshot.val();
      if (data && data.status === 'pending') {
        console.log(`[CMD] Menjalankan: ${data.cmd}`);
        handleCommand(snapshot.key, data);
      }
    });
  } catch (err) {
    console.error('[FATAL] Gagal konek Firebase:', err.message);
    process.exit(1);
  }
}

process.on('uncaughtException', (err) => {
  console.error('[WARN] Uncaught Exception:', err.message);
});

startAgent();
