// Asks a server that speaks HTTP/2, as npm's registry does. The certificate is made for this file and stands for nobody.
import http from 'node:http';
import { createSecureServer } from 'node:http2';

const key = `-----BEGIN PRIVATE KEY-----
MIGHAgEAMBMGByqGSM49AgEGCCqGSM49AwEHBG0wawIBAQQgf/Ylz1gewy2ahghv
8n03Y//zngQ1jzKiKfTx2Jz96QihRANCAAQ03v7Pclo4TOuycCuMlIhMRDUUU2yZ
X2bGJ7uTDJUW99/BCQj/cr+nce1JarcbowBAzLge1o6p6mBPMzazMnKs
-----END PRIVATE KEY-----`;
const cert = `-----BEGIN CERTIFICATE-----
MIIBdTCCARqgAwIBAgIUbcJxPLK13pn+C+rX88XYqZMZZX4wCgYIKoZIzj0EAwIw
FDESMBAGA1UEAwwJbG9jYWxob3N0MCAXDTI2MTIyNzE2NTQwM1oYDzIxMjYxMjAz
MTY1NDAzWjAUMRIwEAYDVQQDDAlsb2NhbGhvc3QwWTATBgcqhkjOPQIBBggqhkjO
PQMBBwNCAAQ03v7Pclo4TOuycCuMlIhMRDUUU2yZX2bGJ7uTDJUW99/BCQj/cr+n
ce1JarcbowBAzLge1o6p6mBPMzazMnKso0gwRjAdBgNVHQ4EFgQU5IrDR1iWTckz
Opqsoc0jZAOjRI8wDwYDVR0TAQH/BAUwAwEB/zAUBgNVHREEDTALgglsb2NhbGhv
c3QwCgYIKoZIzj0EAwIDSQAwRgIhALBuSCGcd5nzPzLQOAZZgut+blXVnGf5sByF
0YA/ZuWCAiEAjDU8tTvI6yMb4BDtMd9bJN2OPXg9fYfxvRQfZBkXzvk=
-----END CERTIFICATE-----`;

const inner = createSecureServer({ key, cert, allowHTTP1: true }, (request, response) => {
  response.writeHead(200, { 'x-but-why-request': 'inner' });
  response.end(request.httpVersion);
}).listen(0);

http.createServer(async (request, response) => {
  const answer = await fetch(`https://localhost:${inner.address().port}/`);
  response.end(await answer.text());
}).listen(Number(process.env.PORT));
