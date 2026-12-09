<?php
/**
 * Copy this file to "config.php" (which is ignored by git) and fill it.
 * `npm run token` generates a token and its hash.
 */
return [
    // Public URL of the registry, without trailing slash.
    'baseUrl' => 'https://npm.tolokoban.org',

    // Users allowed to publish: name => SHA-256 hash (hex) of their token.
    // The server only stores hashes, never the tokens themselves.
    'tokens' => [
        'tolokoban' => 'put-the-sha256-of-your-token-here',
    ],

    // Packages not hosted here are redirected to this registry.
    // Set it to null to answer 404 instead.
    'upstream' => 'https://registry.npmjs.org',
];
