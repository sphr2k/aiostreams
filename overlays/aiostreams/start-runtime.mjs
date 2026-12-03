import { chownSync, copyFileSync, mkdirSync, rmSync } from 'node:fs';

const pebble = '/usr/local/bin/pebble';
const pebbleDir = '/var/lib/pebble';
const aiotvData = '/app/data/aiotv';
const runtime = '/app/runtime';
const { CF_ACCESS_ISSUER, CF_ACCESS_AUDIENCE, AIOSTREAMS_AUTH, EPG_SOURCE_URL } = process.env;

switch (process.argv[2]) {
  case 'aiotv':
    process.execve(process.execPath, [process.execPath, '--max-old-space-size=48', `${runtime}/aiotv/server.mjs`], {
      AIOTV_DATA_DIR: aiotvData,
      DOTNET_ROOT: `${runtime}/dotnet`,
      HOME: aiotvData,
      LD_LIBRARY_PATH: `${runtime}/icu`,
      SSL_CERT_FILE: '/etc/ssl/certs/ca-certificates.crt',
      ...(EPG_SOURCE_URL ? { EPG_SOURCE_URL } : {}),
    });
    break;
  case 'admin':
    process.execve(process.execPath, [process.execPath, `${runtime}/admin/server.mjs`], {
      AIO_ORIGIN: `http://127.0.0.1:${process.env.PORT || 3000}`,
      AIOSTREAMS_AUTH,
      CF_ACCESS_ISSUER,
      CF_ACCESS_AUDIENCE,
      HOST: '0.0.0.0',
      PORT: '8790',
    });
    break;
  case undefined: {
    mkdirSync(aiotvData, { recursive: true, mode: 0o755 });
    chownSync(aiotvData, 1001, 1001);
    const adminLayer = `${pebbleDir}/layers/002-admin.yaml`;
    if (CF_ACCESS_ISSUER && CF_ACCESS_AUDIENCE) {
      copyFileSync(`${runtime}/admin.yaml`, adminLayer);
    } else {
      rmSync(adminLayer, { force: true });
    }
    process.execve(pebble, [pebble, 'run', '--verbose'], { ...process.env, PEBBLE: pebbleDir });
    break;
  }
  default:
    throw new Error('Unknown AIOStreams runtime command');
}
