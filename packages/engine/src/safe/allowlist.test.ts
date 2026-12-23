import { describe, expect, it } from 'vitest';
import { WriteBlockedError } from '../errors.js';
import { checkRequest } from './allowlist.js';
import type { HttpRequest } from './types.js';

const V = '/services/data/v62.0';
const OWNED = '750000000000001AAA';
const FOREIGN = '750000000000002AAA';
const owned = new Set([OWNED]);

const j = (o: unknown) => JSON.stringify(o);
const allowed = (r: HttpRequest) => expect(() => checkRequest(r, owned), `${r.method} ${r.path}`).not.toThrow();
const blocked = (r: HttpRequest) =>
  expect(() => checkRequest(r, owned), `${r.method} ${r.path} ${r.body ?? ''}`).toThrow(WriteBlockedError);

describe('allowlist: permitted reads', () => {
  it.each([
    '/services/data',
    '/services/data/',
    `${V}`,
    `${V}/`,
    `${V}/limits`,
    `${V}/limits/recordCount?sObjects=Account,Contact`,
    `${V}/sobjects`,
    `${V}/sobjects/Account/describe`,
    `${V}/sobjects/Custom__c/describe`,
    `${V}/sobjects/ContentVersion/068000000000001AAA/VersionData`,
    `${V}/sobjects/Attachment/00P000000000001AAA/Body`,
    `${V}/query?q=SELECT+Id+FROM+Account`,
    `${V}/query/01g000000000001AAA-2000`,
    `${V}/queryAll?q=SELECT+Id+FROM+Account`,
    `${V}/jobs/query/${FOREIGN}`,
    `${V}/jobs/query/${OWNED}/results?maxRecords=50000&locator=abc`,
  ])('GET %s', (path) => allowed({ method: 'GET', path }));

  it('HEAD on a read resource', () => allowed({ method: 'HEAD', path: `${V}/limits` }));

  it.each([
    "SELECT Id FROM Account WHERE Name = 'for view'",
    "SELECT Id FROM Account WHERE Name = 'Update Viewstat'",
    "SELECT Id FROM Account WHERE Description = 'it\\'s for update'",
    'SELECT Id, ViewCount__c FROM Account WHERE Name LIKE \'Format%\'',
    "SELECT Id FROM Account WHERE (Name = 'for update') AND (LastModifiedDate >= 2024-01-01T00:00:00Z) ORDER BY Id LIMIT 2000",
  ])('SOQL whose literals mention a blocked clause: %s', (soql) => {
    allowed({ method: 'GET', path: `${V}/query?q=${encodeURIComponent(soql)}` });
    allowed({ method: 'POST', path: `${V}/jobs/query`, body: j({ operation: 'query', query: soql }) });
  });

  it('creates a SELECT query job', () =>
    allowed({ method: 'POST', path: `${V}/jobs/query`, body: j({ operation: 'query', query: 'SELECT Id FROM Account' }) }));

  it('creates a queryAll job with CSV options', () =>
    allowed({
      method: 'POST',
      path: `${V}/jobs/query`,
      body: j({ operation: 'queryAll', query: '  select Id from Account', contentType: 'CSV', columnDelimiter: 'COMMA', lineEnding: 'LF' }),
    }));

  it('ContentDocumentLink read by document IDs', () =>
    allowed({
      method: 'GET',
      path: `${V}/query?q=${encodeURIComponent("SELECT Id, LinkedEntityId FROM ContentDocumentLink WHERE ContentDocumentId IN ('069000000000001AAA', '069000000000002AAA')")}`,
    }));

  it('composite batch of COUNT() queries', () =>
    allowed({
      method: 'POST',
      path: `${V}/composite/batch`,
      body: j({
        haltOnError: false,
        batchRequests: [
          { method: 'GET', url: `${V}/query?q=${encodeURIComponent('SELECT COUNT() FROM Account')}` },
          { method: 'GET', url: `${V}/queryAll?q=${encodeURIComponent("SELECT COUNT() FROM Task WHERE Subject = 'FOR UPDATE'")}` },
        ],
      }),
    }));

  it('composite batch of GETs', () =>
    allowed({
      method: 'POST',
      path: `${V}/composite/batch`,
      body: j({
        haltOnError: false,
        batchRequests: [
          { method: 'GET', url: 'v62.0/sobjects/Account/describe' },
          { method: 'GET', url: `${V}/sobjects/Contact/describe` },
        ],
      }),
    }));

  it('composite batch of LIMIT 1 access probes (query and queryAll)', () =>
    allowed({
      method: 'POST',
      path: `${V}/composite/batch`,
      body: j({
        haltOnError: false,
        batchRequests: [
          { method: 'GET', url: `${V}/query?q=${encodeURIComponent('SELECT Id, Name FROM Account LIMIT 1')}` },
          { method: 'GET', url: `${V}/queryAll?q=${encodeURIComponent("SELECT COUNT() FROM Knowledge__kav WHERE PublishStatus = 'Online'")}` },
        ],
      }),
    }));

  it('aborts and deletes its own query job', () => {
    allowed({ method: 'PATCH', path: `${V}/jobs/query/${OWNED}`, body: j({ state: 'Aborted' }) });
    allowed({ method: 'DELETE', path: `${V}/jobs/query/${OWNED}` });
  });
});

describe('allowlist: every write path is blocked', () => {
  const writes: Array<[string, HttpRequest]> = [
    // jsforce sobject().create / update / upsert / destroy
    ['sobject create', { method: 'POST', path: `${V}/sobjects/Account`, body: j({ Name: 'x' }) }],
    ['sobject update', { method: 'PATCH', path: `${V}/sobjects/Account/001000000000001AAA`, body: j({ Name: 'x' }) }],
    ['sobject upsert', { method: 'PATCH', path: `${V}/sobjects/Account/Ext__c/123`, body: j({ Name: 'x' }) }],
    ['sobject put', { method: 'PUT', path: `${V}/sobjects/Account/001000000000001AAA`, body: j({}) }],
    ['sobject delete', { method: 'DELETE', path: `${V}/sobjects/Account/001000000000001AAA` }],
    ['password reset', { method: 'DELETE', path: `${V}/sobjects/User/005000000000001AAA/password` }],
    ['password set', { method: 'POST', path: `${V}/sobjects/User/005000000000001AAA/password`, body: j({ NewPassword: 'x' }) }],
    // composite APIs
    ['composite', { method: 'POST', path: `${V}/composite`, body: j({ compositeRequest: [] }) }],
    ['composite sobjects create', { method: 'POST', path: `${V}/composite/sobjects`, body: j({ records: [] }) }],
    ['composite sobjects update', { method: 'PATCH', path: `${V}/composite/sobjects`, body: j({ records: [] }) }],
    ['composite sobjects delete', { method: 'DELETE', path: `${V}/composite/sobjects?ids=001000000000001AAA` }],
    ['composite tree', { method: 'POST', path: `${V}/composite/tree/Account`, body: j({ records: [] }) }],
    ['composite graph', { method: 'POST', path: `${V}/composite/graph`, body: j({ graphs: [] }) }],
    [
      'composite batch with PATCH',
      {
        method: 'POST',
        path: `${V}/composite/batch`,
        body: j({ batchRequests: [{ method: 'GET', url: 'v62.0/limits' }, { method: 'PATCH', url: 'v62.0/sobjects/Account/001000000000001AAA', richInput: { Name: 'x' } }] }),
      },
    ],
    [
      'composite batch lower-case method',
      { method: 'POST', path: `${V}/composite/batch`, body: j({ batchRequests: [{ method: 'delete', url: 'v62.0/sobjects/Account/001000000000001AAA' }] }) },
    ],
    [
      'composite batch GET with method override param',
      { method: 'POST', path: `${V}/composite/batch`, body: j({ batchRequests: [{ method: 'GET', url: 'v62.0/sobjects/Account/001000000000001AAA?_HttpMethod=DELETE' }] }) },
    ],
    [
      'composite batch GET to tooling executeAnonymous',
      { method: 'POST', path: `${V}/composite/batch`, body: j({ batchRequests: [{ method: 'GET', url: 'v62.0/tooling/executeAnonymous?anonymousBody=delete+[select+id+from+account];' }] }) },
    ],
    [
      'composite batch probe with a blocked SOQL clause',
      { method: 'POST', path: `${V}/composite/batch`, body: j({ batchRequests: [{ method: 'GET', url: `${V}/query?q=${encodeURIComponent('SELECT Id FROM Account LIMIT 1 FOR UPDATE')}` }] }) },
    ],
    ['composite batch extra field', { method: 'POST', path: `${V}/composite/batch`, body: j({ batchRequests: [{ method: 'GET', url: 'v62.0/limits', richInput: {} }] }) }],
    ['composite batch empty', { method: 'POST', path: `${V}/composite/batch`, body: j({ batchRequests: [] }) }],
    ['composite batch too big', { method: 'POST', path: `${V}/composite/batch`, body: j({ batchRequests: Array.from({ length: 26 }, () => ({ method: 'GET', url: 'v62.0/limits' })) }) }],
    // Bulk ingest (v1 and v2)
    ['bulk2 ingest create', { method: 'POST', path: `${V}/jobs/ingest`, body: j({ object: 'Account', operation: 'delete' }) }],
    ['bulk2 ingest upload', { method: 'PUT', path: `${V}/jobs/ingest/750000000000003AAA/batches`, body: 'Id\n001' }],
    ['bulk2 ingest close', { method: 'PATCH', path: `${V}/jobs/ingest/750000000000003AAA`, body: j({ state: 'UploadComplete' }) }],
    ['bulk2 ingest delete', { method: 'DELETE', path: `${V}/jobs/ingest/750000000000003AAA` }],
    ['bulk v1', { method: 'POST', path: '/services/async/62.0/job', body: '<jobInfo/>' }],
    // query jobs: wrong operation, non-SELECT, foreign job
    ['query job non-query op', { method: 'POST', path: `${V}/jobs/query`, body: j({ operation: 'delete', query: 'SELECT Id FROM Account' }) }],
    ['query job hardDelete op', { method: 'POST', path: `${V}/jobs/query`, body: j({ operation: 'hardDelete', query: 'SELECT Id FROM Account' }) }],
    ['query job not SELECT', { method: 'POST', path: `${V}/jobs/query`, body: j({ operation: 'query', query: 'DELETE FROM Account' }) }],
    ['query job extra field', { method: 'POST', path: `${V}/jobs/query`, body: j({ operation: 'query', query: 'SELECT Id FROM Account', object: 'Account', externalIdFieldName: 'Id' }) }],
    ['query job bad JSON', { method: 'POST', path: `${V}/jobs/query`, body: '{operation:' }],
    ['query job array body', { method: 'POST', path: `${V}/jobs/query`, body: '[]' }],
    ['query job no body', { method: 'POST', path: `${V}/jobs/query` }],
    ['abort foreign job', { method: 'PATCH', path: `${V}/jobs/query/${FOREIGN}`, body: j({ state: 'Aborted' }) }],
    ['delete foreign job', { method: 'DELETE', path: `${V}/jobs/query/${FOREIGN}` }],
    ['own job other state', { method: 'PATCH', path: `${V}/jobs/query/${OWNED}`, body: j({ state: 'UploadComplete' }) }],
    ['own job extra field', { method: 'PATCH', path: `${V}/jobs/query/${OWNED}`, body: j({ state: 'Aborted', x: 1 }) }],
    ['delete own job results', { method: 'DELETE', path: `${V}/jobs/query/${OWNED}/results` }],
    // method-override tricks
    ['_HttpMethod on POST', { method: 'POST', path: `${V}/jobs/query?_HttpMethod=DELETE`, body: j({ operation: 'query', query: 'SELECT Id FROM Account' }) }],
    ['_HttpMethod on GET', { method: 'GET', path: `${V}/sobjects/Account/001000000000001AAA?_HttpMethod=DELETE` }],
    ['_httpmethod lower', { method: 'GET', path: `${V}/sobjects/Account/001000000000001AAA?_httpmethod=PATCH` }],
    ['override header', { method: 'GET', path: `${V}/limits`, headers: { 'X-HTTP-Method-Override': 'DELETE' } }],
    ['override header lower', { method: 'GET', path: `${V}/limits`, headers: { 'x-http-method': 'DELETE' } }],
    ['GET with body', { method: 'GET', path: `${V}/limits`, body: j({ Name: 'x' }) }],
    ['lower-case method', { method: 'delete' as 'DELETE', path: `${V}/sobjects/Account/001000000000001AAA` }],
    ['unknown method', { method: 'MERGE' as 'GET', path: `${V}/limits` }],
    // other endpoints / GETs with side effects
    ['tooling executeAnonymous GET', { method: 'GET', path: `${V}/tooling/executeAnonymous?anonymousBody=delete+[select+id+from+account];` }],
    ['tooling runTestsSynchronous', { method: 'GET', path: `${V}/tooling/runTestsSynchronous?classnames=X` }],
    ['apexrest GET', { method: 'GET', path: '/services/apexrest/DoSomething' }],
    ['apexrest POST', { method: 'POST', path: '/services/apexrest/DoSomething', body: '{}' }],
    ['actions', { method: 'POST', path: `${V}/actions/standard/emailSimple`, body: j({ inputs: [] }) }],
    ['actions GET', { method: 'GET', path: `${V}/actions/custom/flow/Delete_All` }],
    ['connect', { method: 'GET', path: `${V}/connect/communities` }],
    ['process', { method: 'POST', path: `${V}/process/approvals`, body: j({ requests: [] }) }],
    ['metadata soap', { method: 'POST', path: '/services/Soap/m/62.0', body: '<x/>' }],
    ['partner soap', { method: 'POST', path: '/services/Soap/u/62.0', body: '<x/>' }],
    ['oauth revoke', { method: 'POST', path: '/services/oauth2/revoke', body: 'token=x' }],
    // path tricks
    ['absolute url', { method: 'GET', path: 'https://evil.example.com/services/data/v62.0/limits' }],
    ['protocol-relative', { method: 'GET', path: '//evil.example.com/services/data/v62.0/limits' }],
    ['traversal', { method: 'GET', path: `${V}/limits/../../../apexrest/x` }],
    ['dot segment', { method: 'GET', path: `${V}/./limits` }],
    ['encoded slash', { method: 'GET', path: `${V}/sobjects%2F..%2F..%2Fapexrest` }],
    ['encoded dot', { method: 'GET', path: `${V}/%2e%2e/apexrest` }],
    ['backslash', { method: 'GET', path: `${V}\\..\\apexrest` }],
    ['double slash', { method: 'GET', path: `${V}//limits` }],
    ['fragment', { method: 'GET', path: `${V}/limits#x` }],
    ['relative', { method: 'GET', path: 'services/data/v62.0/limits' }],
    ['bad version', { method: 'GET', path: '/services/data/vX/limits' }],
    // SOQL clauses that write metadata (view stats, Knowledge tracking, last viewed/referenced, locks)
    ['SOQL UPDATE VIEWSTAT', { method: 'GET', path: `${V}/query?q=${encodeURIComponent('SELECT Id FROM FAQ__kav UPDATE VIEWSTAT')}` }],
    ['SOQL UPDATE TRACKING', { method: 'GET', path: `${V}/query?q=${encodeURIComponent('SELECT Id FROM FAQ__kav WITH DATA CATEGORY Geo__c AT usa__c UPDATE TRACKING')}` }],
    ['SOQL FOR VIEW', { method: 'GET', path: `${V}/query?q=${encodeURIComponent('SELECT Id FROM Account LIMIT 1 FOR VIEW')}` }],
    ['SOQL FOR REFERENCE (queryAll)', { method: 'GET', path: `${V}/queryAll?q=${encodeURIComponent('SELECT Id FROM Account for   reference')}` }],
    ['ContentDocumentLink create', { method: 'POST', path: `${V}/sobjects/ContentDocumentLink`, body: j({ ContentDocumentId: '069000000000001AAA', LinkedEntityId: '001000000000001AAA' }) }],
    ['ContentDocumentLink update', { method: 'PATCH', path: `${V}/sobjects/ContentDocumentLink/06A000000000001AAA`, body: j({ ShareType: 'C' }) }],
    ['ContentDocumentLink delete', { method: 'DELETE', path: `${V}/sobjects/ContentDocumentLink/06A000000000001AAA` }],
    [
      'composite COUNT() FOR UPDATE',
      {
        method: 'POST',
        path: `${V}/composite/batch`,
        body: j({ batchRequests: [{ method: 'GET', url: `${V}/query?q=${encodeURIComponent('SELECT COUNT() FROM Account FOR UPDATE')}` }] }),
      },
    ],
    ['SOQL FOR UPDATE', { method: 'GET', path: `${V}/query?q=${encodeURIComponent('SELECT Id FROM Account FOR UPDATE')}` }],
    ['SOQL clause after a literal', { method: 'GET', path: `${V}/query?q=${encodeURIComponent("SELECT Id FROM Account WHERE Name = 'it\\'s' FOR VIEW")}` }],
    ['SOQL clause with + spaces', { method: 'GET', path: `${V}/query?q=SELECT+Id+FROM+Account+FOR+VIEW` }],
    ['SOQL second q param', { method: 'GET', path: `${V}/query?q=SELECT+Id+FROM+Account&q=SELECT+Id+FROM+Account+FOR+VIEW` }],
    ['query job FOR VIEW', { method: 'POST', path: `${V}/jobs/query`, body: j({ operation: 'query', query: 'SELECT Id FROM Account FOR VIEW' }) }],
    ['query job UPDATE VIEWSTAT', { method: 'POST', path: `${V}/jobs/query`, body: j({ operation: 'queryAll', query: 'SELECT Id FROM FAQ__kav UPDATE VIEWSTAT' }) }],
    [
      'composite batch with FOR VIEW',
      { method: 'POST', path: `${V}/composite/batch`, body: j({ batchRequests: [{ method: 'GET', url: `v62.0/query?q=${encodeURIComponent('SELECT Id FROM Account FOR VIEW')}` }] }) },
    ],
  ];

  it.each(writes)('%s', (_name, req) => blocked(req));
});
