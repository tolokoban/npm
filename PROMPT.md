Ok, let's try this.
Please implement such a server with all the PHP code in `www/`.

There should be a `maintenance.php` file that will replace the `index.php` and return a maintenance HTTP error code. So, while we are sending updated files to the server, `index.php` will be temporary replaced with the content of `maintenance.php`.

I also need the script:

- `npm run deploy`: update the website with the content of `www/`. First, put the site in maintenance, then send all the files from `www/` (`index.php` must be sent last).

Add, yes, I ned a `README.md` file here to explain how to use this remote registry in my projects (for publishing and for downloading packages).
