// No turn of the event loop between loading and running: messages from another thread do not arrive by themselves.
const { QueryPromise } = require('./graph.mjs');

runQuery(QueryPromise).then(finish);
