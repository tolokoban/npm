<?php
/**
 * During a deployment, this file is uploaded as "index.php", so that
 * every request gets a "503 Service Unavailable" answer.
 * npm and pnpm retry automatically on 503.
 */
http_response_code(503);
header('Retry-After: 60');
header('Cache-Control: no-store');
header('Content-Type: application/json; charset=utf-8');
echo '{"error":"The registry is being updated. Please retry in a minute."}';
