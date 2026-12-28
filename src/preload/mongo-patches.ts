import type { Patch } from './transform.js';

/** Files of the driver `mongodb` and of Mongoose, by the end of their paths: an app can have a package under another name. more: only in some versions. */
export interface Patched { file: RegExp; name: string; needs: Patch[]; more?: Patch[] }

// As in `transform.ts`: a space stands for any white space, and no patch adds a line break. No function is put around one of theirs, that would stand in
// the stack of every error. In `[before(), call, after()][1]` the call is made in between, and what it returns comes out as it was.
const inside = (before: string, call: string): string => `[globalThis.__BUT_WHY__?.${before},${call},globalThis.__BUT_WHY__?.mongoOut()][1]`;

// `bw` is what `mongoCall` gave, where the same function has asked for it. In a function of its own the caller is known already.
const NOTED = 'mongoIn(typeof bw==="object"?bw:undefined)';

export function mongoFiles(patch: (pattern: RegExp, put: string) => Patch): Patched[] {
  const driver = (file: RegExp, ...needs: Patch[]): Patched => ({ file, name: 'MongoDB', needs });
  const mongoose = (file: RegExp, ...needs: Patch[]): Patched => ({ file, name: 'Mongoose', needs });
  return [
    // An operation, however often it is sent.
    driver(/\/lib\/operations\/execute_operation\.js$/,
      patch(/(async\s+function\s+executeOperation \( client , operation , timeoutContext \) \{)([^]*?return\s+await\s+)((?:tryOperation|executeOperationWithRetries) \( operation , \{[^{}]*\} \))( ; \} finally \{ if \([^{}]*\{ await\s+session \. endSession \( \) ; \} \})( \})/,
        '$1const bw=globalThis.__BUT_WHY__?.mongo(client,operation,require);try{$2[bw?.enter(),$3,bw?.leave()][1]$4}catch(error){bw?.failed(error);throw error;}finally{bw?.done();}$5')),
    driver(/\/lib\/cmap\/commands\.js$/,
      patch(/(this \. makeSections \( buffers , command \)[^]*?)(return\s+buffers ;)/, '$1globalThis.__BUT_WHY__?.mongoSent(this.requestId,buffers);$2'),
      patch(/(class\s+OpMsgResponse[^]*?const\s+bin = this \. data \. subarray \([^()]*\) ;)/, '$1globalThis.__BUT_WHY__?.mongoGot(this.responseTo,bin);')),
    driver(/\/lib\/cursor\/abstract_cursor\.js$/,
      patch(/(constructor \( client , namespace , options = \{ \} \) \{ super \( \) ;)/, '$1globalThis.__BUT_WHY__?.mongoCursor(this);'),
      patch(/(= await\s+)(this \. _initialize \( this \. cursorSession \))/, '$1(globalThis.__BUT_WHY__?.mongoOpens(this),$2)'),
      patch(/(executeOperation \) \( )(this \. cursorClient , getMoreOperation)/, '$1(globalThis.__BUT_WHY__?.mongoMore(this,getMoreOperation),this.cursorClient),getMoreOperation')),
    // Many writes go in several operations, and the later ones have no line of the app in their stack. Other packages have files at such paths too.
    driver(/\/mongodb[^/]*\/lib\/bulk\/common\.js$/,
      patch(/(async\s+execute \( options = \{ \} \) \{)/, '$1globalThis.__BUT_WHY__?.mongoMade(this);'),
      patch(/(executeCommands \( (this(?: \. bulkOperation)?) , \{[^{}]*\} \))/, inside('mongoIn($2)', '$1'))),
    driver(/\/mongodb[^/]*\/lib\/collection\.js$/,
      patch(/(async\s+bulkWrite \( operations , options \) \{)([^]*?return\s+await\s+)([^;]*)(?= ; \})/, `$1const bw=globalThis.__BUT_WHY__?.mongoCall();$2${inside('mongoIn(bw)', '$3')}`)),
    driver(/\/mongodb[^/]*\/lib\/mongo_client\.js$/,
      patch(/(async\s+bulkWrite \( models , options \) \{[^]*?return\s+await\s+)([^;]*)(?= ; \})/, `$1${inside('mongoIn()', '$2')}`)),

    // A query runs when somebody waits for it, and then its line is not in the stack any more.
    mongoose(/\/mongoose[^/]*\/lib\/query\.js$/,
      patch(/(function\s+Query \( conditions , options , model , collection \) \{)/, '$1globalThis.__BUT_WHY__?.mongoMade(this);'),
      patch(/(await\s+)((_this|this) \[ thunk \] \( \))/, `$1${inside('mongoIn($3)', '$2')}`),
      patch(/(error = (_this|this) \. model \. schema \. _transformDuplicateKeyError \( error \) ;)/, '$1globalThis.__BUT_WHY__?.mongooseQueryRefused($2,error);')),
    mongoose(/\/mongoose[^/]*\/lib\/aggregate\.js$/,
      patch(/(function\s+Aggregate \( pipeline , modelOrConn \) \{)/, '$1globalThis.__BUT_WHY__?.mongoMade(this);'),
      patch(/(await\s+)((_this|this) \. _connection \. client \. db \( \) \. aggregate \( \3 \. _pipeline , \3 \. options \))/, `$1${inside('mongoIn($3)', '$2')}`),
      patch(/(await\s+)(collection \. aggregate \( (_this|this) \. _pipeline , options \))/, `$1${inside('mongoIn($3)', '$2')}`)),
    mongoose(/\/mongoose[^/]*\/lib\/cursor\/queryCursor\.js$/,
      patch(/(= )(query \. model \. collection \. find \( query \. _conditions , queryCursor \. options \))/, `$1${inside('mongoIn(query)', '$2')}`)),
    mongoose(/\/mongoose[^/]*\/lib\/cursor\/aggregationCursor\.js$/,
      patch(/(= )(model \. collection \. aggregate \( agg \. _pipeline , [^()]*\))/, `$1${inside('mongoIn(agg)', '$2')}`)),
    // Up to version 8 most of this works with callbacks, which no stack goes through.
    mongoose(/\/mongoose[^/]*\/lib\/model\.js$/,
      patch(/(Model \. prototype \. save = async\s+function\s+save \( options \) \{)/, '$1globalThis.__BUT_WHY__?.mongoMade(this);'),
      patch(/((_this|this) \. \$__save \( options (?:\)|, error => \{[^]*?resolve \( \) ; \} \)))(?= ;)/, inside('mongoIn($2)', '$1')),
      patch(/((_this|this) \. \$__handleReject \( error \) ;)(?= (?:throw\s+error|return\s+reject \( error \)) ;)/, '$1globalThis.__BUT_WHY__?.mongooseRefused($2,error);'),
      patch(/(Model \. create = async\s+function\s+create \( doc , options \) \{)/, '$1const bw=globalThis.__BUT_WHY__?.mongoCall();'),
      patch(/(toSave \. \$save \( options \))/, inside('mongoIn(bw)', '$1')),
      patch(/(Model \. insertMany = async\s+function\s+insertMany \( arr , options \) \{)/, '$1const bw=globalThis.__BUT_WHY__?.mongoCall();'),
      patch(/(_insertMany \. call \( ThisModel , arr , options \)|this \. \$__insertMany \( arr , options , \( err , res \) => \{[^]*?resolve \( res \) ; \} \)|parallelLimit \( arr , validateDoc , limit \)|(?:_this|this) \. \$__collection \. insertMany \( docObjects , options \))/, inside(NOTED, '$1')),
      patch(/(error => \{)(?= if \( ordered === false \))/, '$1globalThis.__BUT_WHY__?.mongooseRefused(doc,error);'),
      patch(/(Model \. bulkWrite = async\s+function\s+bulkWrite \( ops , options \) \{)/, '$1const bw=globalThis.__BUT_WHY__?.mongoCall();'),
      patch(/(_bulkWrite \. call \( ThisModel , ops , options \)|this \. \$__collection \. bulkWrite \( (?:ops|validOps) , options \))/, inside(NOTED, '$1'))),
    // What waits for the connection: in a list, or in later versions of 9 with a promise.
    mongoose(/\/mongoose[^/]*\/lib\/collection\.js$/,
      patch(/(Collection \. prototype \. addQueue = function \( name , args \) \{)/, '$1globalThis.__BUT_WHY__?.mongooseWaits(args);'),
      patch(/(this \[ method \[ 0 \] \] \. apply \( this , method \[ 1 \] \))/, inside('mongooseGoesOn(method[1])', '$1'))),
    { ...mongoose(/\/mongoose[^/]*\/lib\/drivers\/node-mongodb-native\/collection\.js$/, patch(/(?=this \. conn \. emit \( ['"]buffer['"] ,)/, 'globalThis.__BUT_WHY__?.mongooseWaits(args);')),
      more: [patch(/(return\s+)(this \[ i \] \. apply \( this , args \))(?= ; \} \) ;)/, `$1${inside('mongooseGoesOn(args)', '$2')}`)] },
  ];
}
