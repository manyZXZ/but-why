const path = require('node:path');
const { QueryPromise } = require(path.resolve('node_modules/drizzle-orm/query-promise.js'));
require('./user.mjs');

runQuery(QueryPromise).then(finish);
