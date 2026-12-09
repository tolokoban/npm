<?php
/**
 * Registry settings. This file contains no secret: it is committed and
 * uploaded by `npm run deploy:www`.
 * The publication tokens are in "tokens.json" on the server, managed by
 * `npm run token` (only their SHA-256 hashes are stored).
 */
return [
    // Public URL of the registry, without trailing slash.
    'baseUrl' => 'https://npm.tolokoban.org',

    // Packages not hosted here are redirected to this registry.
    // Set it to null to answer 404 instead.
    'upstream' => 'https://registry.npmjs.org',
];
