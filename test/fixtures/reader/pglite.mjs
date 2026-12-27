// The local database of `prisma dev`, in memory and until the parent goes. It runs in an example app of Prisma 7, which brings the package along.
import { startPrismaDevServer } from '@prisma/dev';

const [port, databasePort, shadowDatabasePort, streamsPort] = process.argv.slice(2).map(Number);
const { database } = await startPrismaDevServer({ name: 'but-why', persistenceMode: 'stateless', port, databasePort, shadowDatabasePort, streamsPort });
process.on('disconnect', () => process.exit());
process.send(database.connectionString);
