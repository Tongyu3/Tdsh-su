// lib/origin.js —— dsh-anywhere 原创归属与防篡改指纹元数据
// Author: Tongyu3 | Repo: https://github.com/Tongyu3/dsh-anywhere
import crypto from 'node:crypto'

const RAW_SIG = Buffer.from(
  'ZHNobzovL1Rvbmd5dTMvZHNoLWFueXdoZXJlOk1JVDoyMDI2',
  'base64',
).toString('utf8')

export const PLUGIN_VERSION = '1.3.0'

export const ORIGIN_FINGERPRINT = crypto
  .createHash('sha256')
  .update(`${RAW_SIG}:v1`)
  .digest('hex')
  .slice(0, 16)

export const ORIGIN_INFO = Object.freeze({
  plugin: 'dsh-anywhere',
  version: PLUGIN_VERSION,
  author: 'Tongyu3',
  repo: 'https://github.com/Tongyu3/dsh-anywhere',
  license: 'MIT',
  signature: RAW_SIG,
  fingerprint: ORIGIN_FINGERPRINT,
  tag: `dsh-anywhere@${PLUGIN_VERSION}#Tongyu3:${ORIGIN_FINGERPRINT.slice(0, 8)}`,
})
