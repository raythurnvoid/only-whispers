'use strict'

const { createHash, createPublicKey, verify } = require('node:crypto')
const { closeSync, createReadStream, openSync, readSync } = require('node:fs')
const { basename } = require('node:path')

function requireValid(condition) {
  if (!condition) throw new Error('Invalid Windows update')
}

function decode64(value) {
  requireValid(typeof value === 'string' && value.length === 88)
  const bytes = Buffer.from(value, 'base64')
  requireValid(bytes.length === 64 && bytes.toString('base64') === value)
  return bytes
}

function updatePayload(appId, info) {
  requireValid(['creeper', 'only-whispers', 'busy-peasy'].includes(appId))
  const { version, files } = info
  requireValid(typeof version === 'string' && /^(0|[1-9]\d*)(\.(0|[1-9]\d*)){2}$/.test(version))
  requireValid(Array.isArray(files) && files.length === 1 && !('packages' in info))
  const file = files[0]
  requireValid(Object.keys(file).every((key) => ['url', 'size', 'sha512'].includes(key)))
  const { url, size, sha512 } = file
  requireValid(typeof url === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9._-]*\.exe$/.test(url))
  requireValid(Number.isSafeInteger(size) && size > 0)
  decode64(sha512)
  requireValid(!('path' in info) || info.path === url)
  requireValid(!('sha512' in info) || info.sha512 === sha512)
  requireValid(!('sha2' in info) && !('packageInfo' in info))
  const fields = ['electron-windows-update-v1', appId, version, url, String(size), sha512]
  return Buffer.from(fields.join('\n') + '\n', 'utf8')
}

function verifyUpdate(appId, info, publicKeyPem) {
  const key = createPublicKey(publicKeyPem)
  requireValid(key.asymmetricKeyType === 'ec' && key.asymmetricKeyDetails.namedCurve === 'prime256v1')
  const options = { key, dsaEncoding: 'ieee-p1363' }
  requireValid(verify('sha256', updatePayload(appId, info), options, decode64(info.updateSignature)))
  return Object.freeze({ ...info.files[0] })
}

async function verifyInstaller(path, file) {
  requireValid(basename(path) === file.url)
  const hash = createHash('sha512')
  let size = 0
  for await (const chunk of createReadStream(path)) {
    size += chunk.length
    hash.update(chunk)
  }
  requireValid(size === file.size && hash.digest('base64') === file.sha512)
}

// Electron's quit handler cannot wait for an async hash.
function verifyInstallerSync(path, file) {
  requireValid(basename(path) === file.url)
  const hash = createHash('sha512')
  const buffer = Buffer.allocUnsafe(1024 * 1024)
  const fd = openSync(path, 'r')
  let size = 0
  try {
    let count
    while ((count = readSync(fd, buffer)) > 0) {
      hash.update(buffer.subarray(0, count))
      size += count
    }
  } finally {
    closeSync(fd)
  }
  requireValid(size === file.size && hash.digest('base64') === file.sha512)
}

module.exports = { updatePayload, verifyUpdate, verifyInstaller, verifyInstallerSync }
