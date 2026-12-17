'use strict';
// Use only the publishable client key. Never use a service role or admin key.
module.exports = Object.freeze({
  productId: 'siyagha-web',
  supabaseUrl: process.env.SIYAGHA_LICENSE_URL || '',
  publishableKey: process.env.SIYAGHA_LICENSE_PUBLIC_KEY || '',
  offlineGraceMs: 7 * 24 * 60 * 60 * 1000,
});
