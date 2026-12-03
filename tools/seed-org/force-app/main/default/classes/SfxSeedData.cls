/**
 * Seeds a NON-PRODUCTION org with synthetic, linked data across the standard
 * CRM objects, for sf-exfil integration testing.
 *
 * Refuses to run unless the org is a sandbox, scratch org or Developer Edition.
 *
 * Per account "cluster" (defaults in Options):
 *   Account (some in parent/child hierarchies), Contacts (with ReportsTo),
 *   Opportunities (+ line items, a primary contact role, a meeting Event, and
 *   stage changes so OpportunityHistory has rows), Cases (+ CaseComments, some
 *   parent/child), Leads, Tasks on contacts and leads, CampaignMembers, an Asset,
 *   a Contract on every third account, and files: a ContentVersion on the account
 *   (every 4th gets a second version, every 5th is also shared to a contact),
 *   a ContentNote on the first opportunity (only if Notes is enabled), and a classic Attachment on the
 *   first case of every second account.
 *
 * Shared setup (created once, reused on later runs): standard price book activated,
 * 10 Products with PricebookEntries, and 6 Campaigns in a hierarchy (Campaigns
 * need the running user to have "Marketing User"; they're skipped otherwise).
 *
 * Seed data is recognisable for cleanup (see SfxSeedCleanup):
 *   Account.AccountNumber 'SFXSEED-000001'..., Lead/Contact emails @seed.example.com,
 *   Campaign names / file titles 'SFX Seed - ...', Product2.ProductCode 'SFXSEED-...'.
 *
 * Usage (anonymous Apex):
 *   SfxSeedData.run(50);                       // batch, 50 accounts
 *   SfxSeedData.Options o = new SfxSeedData.Options();
 *   o.accounts = 2000; o.files = false;        // tune, then
 *   SfxSeedData.run(o);
 *   SfxSeedData.runNow(o);                     // synchronous, small volumes only
 */
public with sharing class SfxSeedData implements Database.Batchable<Integer>, Database.Stateful {
    public static final String ACCOUNT_PREFIX = 'SFXSEED-';
    public static final String PRODUCT_PREFIX = 'SFXSEED-';
    public static final String NAME_PREFIX = 'SFX Seed - ';
    public static final String EMAIL_DOMAIN = 'seed.example.com';

    /** Salesforce counts most records as 2 KB of data storage. */
    private static final Decimal KB_PER_ROW = 2;
    /** Rough file storage per account with files on (account file, revisions, note, attachment). */
    private static final Decimal FILE_KB_PER_ACCOUNT = 12;
    /** Keep each batch chunk comfortably under the 10k DML rows limit. */
    private static final Integer MAX_ROWS_PER_CHUNK = 8000;

    public class SeedException extends Exception {
    }

    public class Options {
        public Integer accounts = 50;
        public Integer contactsPerAccount = 3;
        public Integer opportunitiesPerAccount = 2;
        public Integer lineItemsPerOpportunity = 2;
        public Integer casesPerAccount = 2;
        public Integer leadsPerAccount = 2;
        public Boolean files = true;
        public Integer batchSize = 25;
        public Boolean skipStorageCheck = false;

        /** Approximate data-storage rows created per account (used for the storage and chunk-size checks). */
        public Integer rowsPerAccount() {
            Integer c = contactsPerAccount, o = opportunitiesPerAccount, k = casesPerAccount, l = leadsPerAccount;
            // account + contacts + contact tasks + opps (opp, items, role, event) + cases (case, comment)
            // + leads (lead, task, campaign member) + contact campaign member + asset + contract
            return 1 + 2 * c + o * (3 + lineItemsPerOpportunity) + 2 * k + 3 * l + 3;
        }
    }

    // ---------------------------------------------------------------------
    // Entry points
    // ---------------------------------------------------------------------

    public static Id run() {
        return run(new Options());
    }

    public static Id run(Integer accounts) {
        Options o = new Options();
        o.accounts = accounts;
        return run(o);
    }

    /** Validates, prepares shared setup records, and starts the batch. Returns the AsyncApexJob Id. */
    public static Id run(Options o) {
        prepare(o);
        Integer chunk = Math.max(1, Math.min(o.batchSize, MAX_ROWS_PER_CHUNK / o.rowsPerAccount()));
        Id jobId = Database.executeBatch(new SfxSeedData(o, nextSeq()), chunk);
        System.debug(LoggingLevel.INFO, 'sf-exfil seed: started job ' + jobId + ' for ' + o.accounts + ' accounts, chunk size ' + chunk);
        return jobId;
    }

    /** Synchronous variant for small volumes (one transaction). Returns rows created per object. */
    public static Map<String, Integer> runNow(Options o) {
        prepare(o);
        if (o.accounts * o.rowsPerAccount() > MAX_ROWS_PER_CHUNK) {
            throw new SeedException('Too many rows for one transaction; use SfxSeedData.run() (batch) instead.');
        }
        Integer first = nextSeq();
        List<Integer> seq = new List<Integer>();
        for (Integer i = 0; i < o.accounts; i++) {
            seq.add(first + i);
        }
        return generate(seq, o);
    }

    private static void prepare(Options o) {
        assertNotProduction();
        validate(o);
        if (o.skipStorageCheck != true) {
            checkStorage(o);
        }
        ensureSetup();
    }

    // ---------------------------------------------------------------------
    // Batch
    // ---------------------------------------------------------------------

    private final Options opts;
    private final Integer firstSeq;
    private Map<String, Integer> totals = new Map<String, Integer>();

    public SfxSeedData(Options opts, Integer firstSeq) {
        this.opts = opts;
        this.firstSeq = firstSeq;
    }

    public Iterable<Integer> start(Database.BatchableContext bc) {
        List<Integer> seq = new List<Integer>();
        for (Integer i = 0; i < opts.accounts; i++) {
            seq.add(firstSeq + i);
        }
        return seq;
    }

    public void execute(Database.BatchableContext bc, List<Integer> scope) {
        Map<String, Integer> made = generate(scope, opts);
        for (String k : made.keySet()) {
            totals.put(k, (totals.containsKey(k) ? totals.get(k) : 0) + made.get(k));
        }
    }

    public void finish(Database.BatchableContext bc) {
        System.debug(LoggingLevel.INFO, 'sf-exfil seed finished. Rows created: ' + JSON.serializePretty(totals));
    }

    // ---------------------------------------------------------------------
    // Guards
    // ---------------------------------------------------------------------

    public static void assertNotProduction() {
        Organization org = [SELECT IsSandbox, OrganizationType FROM Organization LIMIT 1];
        if (!isAllowedOrg(org.IsSandbox, org.OrganizationType)) {
            throw new SeedException(
                'Refusing to seed: this org is not a sandbox, scratch org or Developer Edition (type: ' + org.OrganizationType + ').'
            );
        }
    }

    @TestVisible
    private static Boolean isAllowedOrg(Boolean isSandbox, String orgType) {
        return isSandbox == true || orgType == 'Developer Edition';
    }

    private static void validate(Options o) {
        if (o == null || o.accounts == null || o.accounts < 1 || o.accounts > 100000) {
            throw new SeedException('accounts must be between 1 and 100000');
        }
        List<Integer> perAccount = new List<Integer>{
            o.contactsPerAccount,
            o.opportunitiesPerAccount,
            o.lineItemsPerOpportunity,
            o.casesPerAccount,
            o.leadsPerAccount
        };
        for (Integer v : perAccount) {
            if (v == null || v < 0 || v > 25) {
                throw new SeedException('per-account counts must be between 0 and 25');
            }
        }
        if (o.batchSize == null || o.batchSize < 1 || o.batchSize > 200) {
            throw new SeedException('batchSize must be between 1 and 200');
        }
        if (o.files == null) {
            o.files = false;
        }
    }

    /** Developer Edition orgs only have 5 MB of data storage, so check before filling it. */
    private static void checkStorage(Options o) {
        Map<String, System.OrgLimit> lims = OrgLimits.getMap();
        Decimal dataKb = o.accounts * o.rowsPerAccount() * KB_PER_ROW;
        requireFree(lims.get('DataStorageMB'), dataKb, 'data');
        if (o.files) {
            requireFree(lims.get('FileStorageMB'), o.accounts * FILE_KB_PER_ACCOUNT, 'file');
        }
    }

    private static void requireFree(System.OrgLimit lim, Decimal neededKb, String kind) {
        if (lim == null) {
            return;
        }
        Decimal freeMb = lim.getLimit() - lim.getValue();
        Decimal neededMb = (neededKb / 1024).setScale(1);
        System.debug(LoggingLevel.INFO, 'sf-exfil seed: ~' + neededMb + ' MB ' + kind + ' storage needed, ' + freeMb + ' MB free');
        if (neededMb > freeMb * 0.9) {
            throw new SeedException(
                'Not enough ' + kind + ' storage: need ~' + neededMb + ' MB, ' + freeMb + ' MB free of ' + lim.getLimit() +
                ' MB. Reduce Options.accounts (or set skipStorageCheck = true).'
            );
        }
    }

    // ---------------------------------------------------------------------
    // Shared setup: price book, products, campaigns
    // ---------------------------------------------------------------------

    private static final List<String> PRODUCTS = new List<String>{
        'Platform Licence - Standard', 'Platform Licence - Premium', 'Analytics Add-on', 'Integration Connector Pack',
        'Implementation Services (Day)', 'Training Workshop', 'Premier Support', 'Data Migration Package',
        'Hardware Gateway', 'Sandbox Environment'
    };
    private static final List<Decimal> PRICES = new List<Decimal>{ 1200, 2400, 650, 3900, 1450, 2750, 5000, 8800, 499.95, 300 };
    private static final List<String> CAMPAIGNS = new List<String>{
        'Spring Webinar Series', 'Partner Roadshow', 'Customer Summit', 'Trade Show Booth', 'Email Nurture Q3'
    };

    public static void ensureSetup() {
        Id pricebookId = standardPricebookId();
        update new Pricebook2(Id = pricebookId, IsActive = true);

        String productLike = PRODUCT_PREFIX + '%';
        if ([SELECT COUNT() FROM Product2 WHERE ProductCode LIKE :productLike] == 0) {
            List<String> families = vals(Product2.Family);
            List<Product2> prods = new List<Product2>();
            for (Integer i = 0; i < PRODUCTS.size(); i++) {
                prods.add(
                    new Product2(
                        Name = PRODUCTS[i],
                        ProductCode = PRODUCT_PREFIX + 'P' + String.valueOf(i + 1).leftPad(3, '0'),
                        Family = pick(families),
                        IsActive = true,
                        Description = pick(LOREM)
                    )
                );
            }
            insert prods;
            List<PricebookEntry> entries = new List<PricebookEntry>();
            for (Integer i = 0; i < prods.size(); i++) {
                entries.add(new PricebookEntry(Pricebook2Id = pricebookId, Product2Id = prods[i].Id, UnitPrice = PRICES[i], IsActive = true));
            }
            insert entries;
        }

        Boolean marketingUser = [SELECT UserPermissionsMarketingUser FROM User WHERE Id = :UserInfo.getUserId()].UserPermissionsMarketingUser;
        String campaignLike = NAME_PREFIX + '%';
        if (!marketingUser) {
            System.debug(LoggingLevel.WARN, 'sf-exfil seed: running user is not a Marketing User; skipping Campaigns and CampaignMembers.');
        } else if ([SELECT COUNT() FROM Campaign WHERE Name LIKE :campaignLike] == 0) {
            List<String> types = vals(Campaign.Type), statuses = vals(Campaign.Status);
            Date today = Date.today();
            Campaign parent = new Campaign(
                Name = NAME_PREFIX + 'FY Programs',
                IsActive = true,
                Type = pick(types),
                Status = pick(statuses),
                StartDate = today.addMonths(-12),
                EndDate = today.addMonths(12),
                BudgetedCost = 250000
            );
            insert parent;
            List<Campaign> children = new List<Campaign>();
            for (String name : CAMPAIGNS) {
                Date startDate = today.addDays(-between(0, 300));
                children.add(
                    new Campaign(
                        Name = NAME_PREFIX + name,
                        ParentId = parent.Id,
                        IsActive = true,
                        Type = pick(types),
                        Status = pick(statuses),
                        StartDate = startDate,
                        EndDate = startDate.addDays(between(14, 120)),
                        BudgetedCost = between(5, 80) * 1000,
                        ActualCost = between(2, 60) * 1000,
                        ExpectedRevenue = between(50, 900) * 1000,
                        ExpectedResponse = between(1, 15),
                        NumberSent = between(500, 20000),
                        Description = description(name)
                    )
                );
            }
            insert children;
        }
    }

    private static Id standardPricebookId() {
        if (Test.isRunningTest()) {
            return Test.getStandardPricebookId();
        }
        List<Pricebook2> pbs = [SELECT Id FROM Pricebook2 WHERE IsStandard = TRUE LIMIT 1];
        if (pbs.isEmpty()) {
            throw new SeedException('No standard price book found.');
        }
        return pbs[0].Id;
    }

    /** Next account sequence number, so repeated runs keep AccountNumbers distinct. */
    private static Integer nextSeq() {
        String accountLike = ACCOUNT_PREFIX + '%';
        List<Account> last = [
            SELECT AccountNumber
            FROM Account
            WHERE AccountNumber LIKE :accountLike
            ORDER BY AccountNumber DESC
            LIMIT 1
        ];
        if (last.isEmpty()) {
            return 1;
        }
        String digits = last[0].AccountNumber.removeStart(ACCOUNT_PREFIX);
        return digits.isNumeric() ? Integer.valueOf(digits) + 1 : 1;
    }

    // ---------------------------------------------------------------------
    // Reference data loaded once per chunk
    // ---------------------------------------------------------------------

    private class Refs {
        Id pricebookId;
        List<PricebookEntry> entries;
        List<Id> campaignIds;
        List<OpportunityStage> stages = new List<OpportunityStage>();
        List<String> leadStatuses = new List<String>();
        List<String> accountTypes = vals(Account.Type);
        List<String> industries = vals(Account.Industry);
        List<String> ratings = vals(Account.Rating);
        List<String> ownerships = vals(Account.Ownership);
        List<String> salutations = vals(Contact.Salutation);
        List<String> contactSources = vals(Contact.LeadSource);
        List<String> leadSources = vals(Lead.LeadSource);
        List<String> leadIndustries = vals(Lead.Industry);
        List<String> leadRatings = vals(Lead.Rating);
        List<String> oppTypes = vals(Opportunity.Type);
        List<String> oppSources = vals(Opportunity.LeadSource);
        List<String> contactRoles = vals(OpportunityContactRole.Role);
        List<String> caseStatuses = vals(Case.Status);
        List<String> casePriorities = vals(Case.Priority);
        List<String> caseOrigins = vals(Case.Origin);
        List<String> caseTypes = vals(Case.Type);
        List<String> caseReasons = vals(Case.Reason);
        List<String> taskStatuses = vals(Task.Status);
        List<String> taskPriorities = vals(Task.Priority);
        List<String> taskTypes = vals(Task.Type);
        List<String> assetStatuses = vals(Asset.Status);

        Refs() {
            pricebookId = standardPricebookId();
            String productLike = PRODUCT_PREFIX + '%';
            entries = [
                SELECT Id, UnitPrice, Product2Id, Product2.Name
                FROM PricebookEntry
                WHERE Pricebook2Id = :pricebookId AND IsActive = TRUE AND Product2.ProductCode LIKE :productLike
            ];
            if (entries.isEmpty()) {
                throw new SeedException('Seed products are missing; call SfxSeedData.ensureSetup() first (run() and runNow() do this).');
            }
            String campaignLike = NAME_PREFIX + '%';
            campaignIds = new List<Id>(new Map<Id, Campaign>([SELECT Id FROM Campaign WHERE Name LIKE :campaignLike AND IsActive = TRUE]).keySet());
            stages = [SELECT ApiName, IsClosed, IsWon, SortOrder FROM OpportunityStage WHERE IsActive = TRUE ORDER BY SortOrder];
            if (stages.isEmpty()) {
                throw new SeedException('No active opportunity stages found.');
            }
            for (LeadStatus s : [SELECT ApiName FROM LeadStatus WHERE IsConverted = FALSE]) {
                leadStatuses.add(s.ApiName);
            }
        }

        /** The stage after an open stage, or null. */
        OpportunityStage nextStage(String apiName) {
            for (Integer i = 0; i < stages.size() - 1; i++) {
                if (stages[i].ApiName == apiName && !stages[i].IsClosed) {
                    return stages[i + 1];
                }
            }
            return null;
        }
    }

    // ---------------------------------------------------------------------
    // Generation
    // ---------------------------------------------------------------------

    /** Creates one account cluster per sequence number. Callers must have run ensureSetup(). */
    public static Map<String, Integer> generate(List<Integer> seq, Options o) {
        Refs r = new Refs();
        Map<String, Integer> made = new Map<String, Integer>();
        Date today = Date.today();
        Integer n = seq.size();

        // Accounts, with some parent/child hierarchies (parent is always an earlier account, so no cycles).
        List<Account> accts = new List<Account>();
        for (Integer num : seq) {
            accts.add(newAccount(num, r));
        }
        ins(accts, made);
        List<Account> hierarchy = new List<Account>();
        for (Integer j = 1; j < n; j++) {
            if (chance(0.2)) {
                hierarchy.add(new Account(Id = accts[j].Id, ParentId = accts[rnd(j)].Id));
            }
        }
        upd(hierarchy);

        // Contacts, each reporting to an earlier contact at the same account.
        List<List<Contact>> contactsOf = new List<List<Contact>>();
        List<Contact> contacts = new List<Contact>();
        for (Integer j = 0; j < n; j++) {
            List<Contact> cs = new List<Contact>();
            for (Integer k = 0; k < o.contactsPerAccount; k++) {
                cs.add(newContact(accts[j], seq[j], k, r, today));
            }
            contactsOf.add(cs);
            contacts.addAll(cs);
        }
        ins(contacts, made);
        List<Contact> reportsTo = new List<Contact>();
        for (List<Contact> cs : contactsOf) {
            for (Integer k = 1; k < cs.size(); k++) {
                reportsTo.add(new Contact(Id = cs[k].Id, ReportsToId = cs[rnd(k)].Id));
            }
        }
        upd(reportsTo);

        // Opportunities with line items, a primary contact role and a meeting.
        List<List<Opportunity>> oppsOf = new List<List<Opportunity>>();
        List<Opportunity> opps = new List<Opportunity>();
        for (Integer j = 0; j < n; j++) {
            List<Opportunity> os = new List<Opportunity>();
            for (Integer k = 0; k < o.opportunitiesPerAccount; k++) {
                os.add(newOpportunity(accts[j], r, o, today));
            }
            oppsOf.add(os);
            opps.addAll(os);
        }
        ins(opps, made);

        List<OpportunityLineItem> items = new List<OpportunityLineItem>();
        List<OpportunityContactRole> roles = new List<OpportunityContactRole>();
        List<Event> events = new List<Event>();
        for (Integer j = 0; j < n; j++) {
            for (Opportunity op : oppsOf[j]) {
                for (Integer k = 0; k < o.lineItemsPerOpportunity; k++) {
                    items.add(newLineItem(op, r));
                }
                if (!contactsOf[j].isEmpty()) {
                    Contact c = contactsOf[j][rnd(contactsOf[j].size())];
                    roles.add(new OpportunityContactRole(OpportunityId = op.Id, ContactId = c.Id, Role = pick(r.contactRoles), IsPrimary = true));
                    events.add(newEvent(op, c));
                }
            }
        }
        ins(items, made);
        ins(roles, made);
        ins(events, made);

        // Move about half the open deals one stage on, so OpportunityHistory has rows.
        List<Opportunity> moved = new List<Opportunity>();
        for (Opportunity op : opps) {
            OpportunityStage next = r.nextStage(op.StageName);
            if (next != null && chance(0.5)) {
                moved.add(new Opportunity(Id = op.Id, StageName = next.ApiName));
            }
        }
        upd(moved);

        // Cases, comments, and some parent/child cases.
        List<List<Case>> casesOf = new List<List<Case>>();
        List<Case> cases = new List<Case>();
        for (Integer j = 0; j < n; j++) {
            List<Case> cs = new List<Case>();
            for (Integer k = 0; k < o.casesPerAccount; k++) {
                Contact c = contactsOf[j].isEmpty() ? null : contactsOf[j][rnd(contactsOf[j].size())];
                cs.add(newCase(accts[j], c, r));
            }
            casesOf.add(cs);
            cases.addAll(cs);
        }
        ins(cases, made);
        List<Case> childCases = new List<Case>();
        for (List<Case> cs : casesOf) {
            if (cs.size() > 1 && chance(0.3)) {
                childCases.add(new Case(Id = cs[1].Id, ParentId = cs[0].Id));
            }
        }
        upd(childCases);
        List<CaseComment> comments = new List<CaseComment>();
        for (Case c : cases) {
            comments.add(new CaseComment(ParentId = c.Id, CommentBody = description(c.Subject), IsPublished = chance(0.5)));
        }
        ins(comments, made);

        // Leads (stand-alone, not converted).
        List<Lead> leads = new List<Lead>();
        for (Integer j = 0; j < n; j++) {
            for (Integer k = 0; k < o.leadsPerAccount; k++) {
                leads.add(newLead(seq[j], k, r));
            }
        }
        ins(leads, made);

        // Tasks: one per contact (on the account or one of its deals), one per lead.
        List<Task> tasks = new List<Task>();
        for (Integer j = 0; j < n; j++) {
            for (Contact c : contactsOf[j]) {
                Id whatId = (!oppsOf[j].isEmpty() && chance(0.5)) ? oppsOf[j][rnd(oppsOf[j].size())].Id : accts[j].Id;
                tasks.add(newTask(c.Id, whatId, r, today));
            }
        }
        for (Lead l : leads) {
            tasks.add(newTask(l.Id, null, r, today));
        }
        ins(tasks, made);

        // Campaign members: every lead, plus the first contact of each account.
        if (!r.campaignIds.isEmpty()) {
            List<CampaignMember> members = new List<CampaignMember>();
            for (Lead l : leads) {
                members.add(new CampaignMember(CampaignId = r.campaignIds[rnd(r.campaignIds.size())], LeadId = l.Id));
            }
            for (List<Contact> cs : contactsOf) {
                if (!cs.isEmpty()) {
                    members.add(new CampaignMember(CampaignId = r.campaignIds[rnd(r.campaignIds.size())], ContactId = cs[0].Id));
                }
            }
            ins(members, made);
        }

        // Assets on every account, Contracts on every third.
        List<Asset> assets = new List<Asset>();
        List<Contract> contracts = new List<Contract>();
        for (Integer j = 0; j < n; j++) {
            Contact first = contactsOf[j].isEmpty() ? null : contactsOf[j][0];
            assets.add(newAsset(accts[j], first, seq[j], r, today));
            if (Math.mod(seq[j], 3) == 0) {
                contracts.add(newContract(accts[j], first, today));
            }
        }
        ins(assets, made);
        ins(contracts, made);

        if (o.files) {
            addFiles(seq, accts, contactsOf, oppsOf, casesOf, made);
        }
        return made;
    }

    private static void addFiles(
        List<Integer> seq,
        List<Account> accts,
        List<List<Contact>> contactsOf,
        List<List<Opportunity>> oppsOf,
        List<List<Case>> casesOf,
        Map<String, Integer> made
    ) {
        // One file per account, published to the account.
        List<ContentVersion> docs = new List<ContentVersion>();
        for (Integer j = 0; j < accts.size(); j++) {
            String ext = FILE_EXTS[Math.mod(seq[j], FILE_EXTS.size())];
            docs.add(
                new ContentVersion(
                    Title = NAME_PREFIX + accts[j].Name + ' account plan',
                    PathOnClient = 'account-plan-' + seq[j] + '.' + ext,
                    VersionData = Blob.valueOf(fileBody(accts[j].Name, ext)),
                    FirstPublishLocationId = accts[j].Id,
                    Description = 'Synthetic file generated by the sf-exfil seed script'
                )
            );
        }
        ins(docs, made);
        Map<Id, ContentVersion> saved = new Map<Id, ContentVersion>(
            [SELECT Id, ContentDocumentId, Title, PathOnClient FROM ContentVersion WHERE Id IN :docs]
        );

        // Second versions (so IsLatest matters) and extra links (files shared to more than one record).
        List<ContentVersion> revisions = new List<ContentVersion>();
        List<ContentDocumentLink> links = new List<ContentDocumentLink>();
        for (Integer j = 0; j < accts.size(); j++) {
            ContentVersion v = saved.get(docs[j].Id);
            if (Math.mod(seq[j], 4) == 0) {
                revisions.add(
                    new ContentVersion(
                        ContentDocumentId = v.ContentDocumentId,
                        Title = v.Title,
                        PathOnClient = v.PathOnClient,
                        VersionData = Blob.valueOf(fileBody(accts[j].Name, v.PathOnClient.substringAfterLast('.')) + '\nRevision 2'),
                        ReasonForChange = 'Updated forecast'
                    )
                );
            }
            if (Math.mod(seq[j], 5) == 0 && !contactsOf[j].isEmpty()) {
                links.add(new ContentDocumentLink(ContentDocumentId = v.ContentDocumentId, LinkedEntityId = contactsOf[j][0].Id, ShareType = 'V'));
            }
        }
        ins(revisions, made);

        // Enhanced notes on the first opportunity of each account. ContentNote only exists when
        // Notes is enabled (Setup > Notes Settings), so it is referenced dynamically to keep the
        // class compiling in orgs without it.
        Schema.SObjectType noteType = Schema.getGlobalDescribe().get('ContentNote');
        List<SObject> notes = new List<SObject>();
        List<Id> noteTargets = new List<Id>();
        if (noteType == null) {
            System.debug(LoggingLevel.WARN, 'sf-exfil seed: Notes is not enabled in this org; skipping ContentNote.');
        } else {
            for (Integer j = 0; j < accts.size(); j++) {
                if (!oppsOf[j].isEmpty()) {
                    String html = '<p>' + ('Call with ' + accts[j].Name + '.').escapeXml() + '</p><p>' + pick(LOREM).escapeXml() + '</p>';
                    SObject note = noteType.newSObject();
                    note.put('Title', NAME_PREFIX + 'call notes ' + seq[j]);
                    note.put('Content', Blob.valueOf(html));
                    notes.add(note);
                    noteTargets.add(oppsOf[j][0].Id);
                }
            }
        }
        ins(notes, made);
        for (Integer i = 0; i < notes.size(); i++) {
            links.add(new ContentDocumentLink(ContentDocumentId = notes[i].Id, LinkedEntityId = noteTargets[i], ShareType = 'V'));
        }
        ins(links, made);

        // Classic attachments on the first case of every second account.
        List<Attachment> attachments = new List<Attachment>();
        for (Integer j = 0; j < accts.size(); j++) {
            if (Math.mod(seq[j], 2) == 0 && !casesOf[j].isEmpty()) {
                attachments.add(
                    new Attachment(
                        ParentId = casesOf[j][0].Id,
                        Name = 'case-log-' + seq[j] + '.txt',
                        ContentType = 'text/plain',
                        Body = Blob.valueOf(fileBody(casesOf[j][0].Subject, 'txt')),
                        Description = 'Synthetic attachment'
                    )
                );
            }
        }
        ins(attachments, made);
    }

    // ---------------------------------------------------------------------
    // Record builders
    // ---------------------------------------------------------------------

    private static Account newAccount(Integer num, Refs r) {
        String name = companyName();
        List<String> bill = randomPlace();
        Boolean sameShipping = chance(0.7);
        List<String> ship = sameShipping ? bill : randomPlace();
        String billStreet = street();
        return new Account(
            Name = name,
            AccountNumber = ACCOUNT_PREFIX + String.valueOf(num).leftPad(6, '0'),
            Type = pick(r.accountTypes),
            Industry = pick(r.industries),
            Rating = pick(r.ratings),
            Ownership = pick(r.ownerships),
            AnnualRevenue = between(1, 5000) * 10000,
            NumberOfEmployees = between(5, 20000),
            Phone = phone(),
            Fax = chance(0.3) ? phone() : null,
            Website = 'https://www.' + slug(name) + '.example.com',
            Sic = String.valueOf(between(1000, 9999)),
            Site = bill[0],
            Description = description(name),
            BillingStreet = billStreet,
            BillingCity = bill[0],
            BillingState = bill[1],
            BillingPostalCode = bill[2],
            BillingCountry = bill[3],
            BillingLatitude = Decimal.valueOf(bill[4]),
            BillingLongitude = Decimal.valueOf(bill[5]),
            ShippingStreet = sameShipping ? billStreet : street(),
            ShippingCity = ship[0],
            ShippingState = ship[1],
            ShippingPostalCode = ship[2],
            ShippingCountry = ship[3]
        );
    }

    private static Contact newContact(Account a, Integer num, Integer k, Refs r, Date today) {
        return new Contact(
            AccountId = a.Id,
            Salutation = pick(r.salutations),
            FirstName = pick(FIRST_NAMES),
            LastName = pick(LAST_NAMES),
            Title = pick(TITLES),
            Department = pick(DEPARTMENTS),
            Email = 'contact' + num + '-' + k + '@' + EMAIL_DOMAIN,
            Phone = phone(),
            MobilePhone = chance(0.6) ? phone() : null,
            Birthdate = today.addDays(-between(22 * 365, 65 * 365)),
            LeadSource = pick(r.contactSources),
            MailingStreet = a.BillingStreet,
            MailingCity = a.BillingCity,
            MailingState = a.BillingState,
            MailingPostalCode = a.BillingPostalCode,
            MailingCountry = a.BillingCountry,
            MailingLatitude = a.BillingLatitude,
            MailingLongitude = a.BillingLongitude,
            HasOptedOutOfEmail = chance(0.1),
            DoNotCall = chance(0.05),
            Description = chance(0.3) ? description(a.Name) : null
        );
    }

    private static Opportunity newOpportunity(Account a, Refs r, Options o, Date today) {
        OpportunityStage st = r.stages[rnd(r.stages.size())];
        Opportunity op = new Opportunity(
            AccountId = a.Id,
            Name = a.Name + ' - ' + pick(OPP_KINDS),
            StageName = st.ApiName,
            CloseDate = st.IsClosed ? today.addDays(-between(1, 540)) : today.addDays(between(7, 270)),
            Type = pick(r.oppTypes),
            LeadSource = pick(r.oppSources),
            Pricebook2Id = r.pricebookId,
            NextStep = st.IsClosed ? null : pick(NEXT_STEPS),
            Description = description(a.Name),
            CampaignId = (!r.campaignIds.isEmpty() && chance(0.3)) ? r.campaignIds[rnd(r.campaignIds.size())] : null
        );
        if (o.lineItemsPerOpportunity == 0) {
            op.Amount = between(5, 500) * 1000;
        }
        return op;
    }

    private static OpportunityLineItem newLineItem(Opportunity op, Refs r) {
        PricebookEntry e = r.entries[rnd(r.entries.size())];
        return new OpportunityLineItem(
            OpportunityId = op.Id,
            PricebookEntryId = e.Id,
            Quantity = between(1, 25),
            UnitPrice = (e.UnitPrice * between(80, 100) / 100).setScale(2),
            ServiceDate = op.CloseDate,
            Description = chance(0.3) ? pick(LOREM) : null
        );
    }

    private static Event newEvent(Opportunity op, Contact c) {
        Datetime startAt = Datetime.newInstance(op.CloseDate.addDays(-between(1, 30)), Time.newInstance(between(8, 16), 15 * rnd(4), 0, 0));
        return new Event(
            WhatId = op.Id,
            WhoId = c.Id,
            Subject = pick(EVENT_SUBJECTS),
            StartDateTime = startAt,
            EndDateTime = startAt.addMinutes(30 * between(1, 4)),
            Location = randomPlace()[0],
            Description = chance(0.5) ? description(op.Name) : null
        );
    }

    private static Case newCase(Account a, Contact c, Refs r) {
        String subject = pick(CASE_SUBJECTS);
        return new Case(
            AccountId = a.Id,
            ContactId = c?.Id,
            Subject = subject,
            Description = description(subject),
            Status = pick(r.caseStatuses),
            Priority = pick(r.casePriorities),
            Origin = pick(r.caseOrigins),
            Type = pick(r.caseTypes),
            Reason = pick(r.caseReasons)
        );
    }

    private static Lead newLead(Integer num, Integer k, Refs r) {
        List<String> p = randomPlace();
        String company = companyName();
        return new Lead(
            FirstName = pick(FIRST_NAMES),
            LastName = pick(LAST_NAMES),
            Company = company,
            Title = pick(TITLES),
            Email = 'lead' + num + '-' + k + '@' + EMAIL_DOMAIN,
            Phone = phone(),
            MobilePhone = chance(0.5) ? phone() : null,
            Website = 'https://www.' + slug(company) + '.example.com',
            Status = pick(r.leadStatuses),
            LeadSource = pick(r.leadSources),
            Industry = pick(r.leadIndustries),
            Rating = pick(r.leadRatings),
            AnnualRevenue = between(1, 2000) * 10000,
            NumberOfEmployees = between(1, 5000),
            Street = street(),
            City = p[0],
            State = p[1],
            PostalCode = p[2],
            Country = p[3],
            Latitude = Decimal.valueOf(p[4]),
            Longitude = Decimal.valueOf(p[5]),
            HasOptedOutOfEmail = chance(0.1),
            Description = chance(0.4) ? description(company) : null
        );
    }

    private static Task newTask(Id whoId, Id whatId, Refs r, Date today) {
        return new Task(
            WhoId = whoId,
            WhatId = whatId,
            Subject = pick(TASK_SUBJECTS),
            Status = pick(r.taskStatuses),
            Priority = pick(r.taskPriorities),
            Type = pick(r.taskTypes),
            ActivityDate = today.addDays(between(-120, 60)),
            Description = chance(0.5) ? description('') : null
        );
    }

    private static Asset newAsset(Account a, Contact c, Integer num, Refs r, Date today) {
        PricebookEntry e = r.entries[rnd(r.entries.size())];
        Date bought = today.addDays(-between(30, 900));
        return new Asset(
            Name = e.Product2.Name,
            AccountId = a.Id,
            ContactId = c?.Id,
            Product2Id = e.Product2Id,
            SerialNumber = 'SN-' + num + '-' + between(10000, 99999),
            PurchaseDate = bought,
            InstallDate = bought.addDays(between(1, 30)),
            UsageEndDate = bought.addYears(3),
            Quantity = between(1, 10),
            Price = e.UnitPrice,
            Status = pick(r.assetStatuses),
            Description = chance(0.3) ? pick(LOREM) : null
        );
    }

    private static Contract newContract(Account a, Contact c, Date today) {
        Date startDate = today.addDays(-between(0, 365));
        return new Contract(
            AccountId = a.Id,
            Status = 'Draft',
            StartDate = startDate,
            ContractTerm = CONTRACT_TERMS[rnd(CONTRACT_TERMS.size())],
            CustomerSignedId = c?.Id,
            CustomerSignedTitle = c?.Title,
            CustomerSignedDate = c == null ? null : startDate.addDays(-between(1, 14)),
            BillingStreet = a.BillingStreet,
            BillingCity = a.BillingCity,
            BillingState = a.BillingState,
            BillingPostalCode = a.BillingPostalCode,
            BillingCountry = a.BillingCountry,
            Description = description(a.Name)
        );
    }

    // ---------------------------------------------------------------------
    // DML helpers
    // ---------------------------------------------------------------------

    /** Insert all-or-nothing, saving past "Allow" duplicate rules, and count what was created. */
    private static void ins(List<SObject> recs, Map<String, Integer> made) {
        if (recs.isEmpty()) {
            return;
        }
        Database.insert(recs, dmlOptions());
        String key = String.valueOf(recs[0].getSObjectType());
        made.put(key, (made.containsKey(key) ? made.get(key) : 0) + recs.size());
    }

    private static void upd(List<SObject> recs) {
        if (!recs.isEmpty()) {
            Database.update(recs, dmlOptions());
        }
    }

    private static Database.DMLOptions dmlOptions() {
        Database.DMLOptions opt = new Database.DMLOptions();
        opt.OptAllOrNone = true;
        opt.DuplicateRuleHeader.allowSave = true;
        opt.DuplicateRuleHeader.runAsCurrentUser = true;
        return opt;
    }

    // ---------------------------------------------------------------------
    // Random helpers
    // ---------------------------------------------------------------------

    /** 0 .. n-1 */
    private static Integer rnd(Integer n) {
        return n <= 0 ? 0 : Math.floor(Math.random() * n).intValue();
    }

    /** lo .. hi inclusive */
    private static Integer between(Integer lo, Integer hi) {
        return lo + rnd(hi - lo + 1);
    }

    private static Boolean chance(Decimal p) {
        return Decimal.valueOf(Math.random()) < p;
    }

    private static String pick(List<String> xs) {
        return (xs == null || xs.isEmpty()) ? null : xs[rnd(xs.size())];
    }

    private static List<String> vals(Schema.SObjectField f) {
        List<String> out = new List<String>();
        for (Schema.PicklistEntry e : f.getDescribe().getPicklistValues()) {
            if (e.isActive()) {
                out.add(e.getValue());
            }
        }
        return out;
    }

    private static List<String> randomPlace() {
        return PLACES[rnd(PLACES.size())];
    }

    private static String companyName() {
        return pick(COMPANY_A) + ' ' + pick(COMPANY_B) + ' ' + pick(COMPANY_SUFFIX);
    }

    private static String street() {
        String line = between(1, 999) + ' ' + pick(STREET_NAMES) + ' ' + pick(STREET_TYPES);
        // Some multi-line street addresses, to exercise newlines in compound fields.
        return chance(0.15) ? 'Level ' + between(2, 30) + '\n' + line : line;
    }

    private static String phone() {
        return '(555) 555-' + String.valueOf(between(0, 9999)).leftPad(4, '0');
    }

    private static String slug(String s) {
        return s.toLowerCase().replaceAll('[^a-z0-9]+', '-').removeStart('-').removeEnd('-');
    }

    /** Text with the awkward bits an exporter must survive: quotes, commas, newlines and non-ASCII. */
    private static String description(String subject) {
        List<String> parts = new List<String>{ pick(LOREM), pick(LOREM) };
        Decimal x = Decimal.valueOf(Math.random());
        if (x < 0.15) {
            parts.add('Quoted: "' + subject + '", with commas, and a trailing comma,');
        } else if (x < 0.25) {
            parts.add('Unicode: café, naïve, Zürich, 東京, Ελλάδα, 😀');
        }
        return String.join(parts, chance(0.4) ? '\n' : ' ');
    }

    private static String fileBody(String subject, String ext) {
        Integer lines = between(5, 150);
        List<String> out = new List<String>();
        if (ext == 'csv') {
            out.add('quarter,region,revenue,notes');
            for (Integer i = 0; i < lines; i++) {
                out.add(
                    'Q' + (Math.mod(i, 4) + 1) + ',' + randomPlace()[0] + ',' + between(1000, 99999) + '.' +
                    String.valueOf(rnd(100)).leftPad(2, '0') + ',"' + pick(LOREM).replace('"', '""') + '"'
                );
            }
        } else {
            out.add((ext == 'md' ? '# ' : '') + subject);
            for (Integer i = 0; i < lines; i++) {
                out.add(pick(LOREM));
            }
        }
        return String.join(out, '\n');
    }

    // ---------------------------------------------------------------------
    // Word lists (all synthetic)
    // ---------------------------------------------------------------------

    private static final List<String> FILE_EXTS = new List<String>{ 'txt', 'csv', 'md' };
    private static final List<Integer> CONTRACT_TERMS = new List<Integer>{ 12, 24, 36 };

    // city, state (null where none), postcode, country, latitude, longitude
    private static final List<List<String>> PLACES = new List<List<String>>{
        new List<String>{ 'San Francisco', 'California', '94105', 'United States', '37.7897', '-122.3942' },
        new List<String>{ 'Austin', 'Texas', '78701', 'United States', '30.2672', '-97.7431' },
        new List<String>{ 'New York', 'New York', '10001', 'United States', '40.7506', '-73.9972' },
        new List<String>{ 'Chicago', 'Illinois', '60601', 'United States', '41.8864', '-87.6186' },
        new List<String>{ 'Seattle', 'Washington', '98101', 'United States', '47.6101', '-122.3344' },
        new List<String>{ 'Sydney', 'New South Wales', '2000', 'Australia', '-33.8688', '151.2093' },
        new List<String>{ 'Melbourne', 'Victoria', '3000', 'Australia', '-37.8136', '144.9631' },
        new List<String>{ 'Brisbane', 'Queensland', '4000', 'Australia', '-27.4698', '153.0251' },
        new List<String>{ 'Perth', 'Western Australia', '6000', 'Australia', '-31.9523', '115.8613' },
        new List<String>{ 'Toronto', 'Ontario', 'M5H 2N2', 'Canada', '43.6487', '-79.3817' },
        new List<String>{ 'Vancouver', 'British Columbia', 'V6B 1A1', 'Canada', '49.2827', '-123.1207' },
        new List<String>{ 'London', null, 'EC2V 7HH', 'United Kingdom', '51.5155', '-0.0922' },
        new List<String>{ 'Berlin', null, '10115', 'Germany', '52.5200', '13.4050' },
        new List<String>{ 'Auckland', null, '1010', 'New Zealand', '-36.8485', '174.7633' }
    };

    private static final List<String> FIRST_NAMES = new List<String>{
        'Olivia', 'Liam', 'Ava', 'Noah', 'Isla', 'Jack', 'Mia', 'Lucas', 'Grace', 'Ethan', 'Chloe', 'Mateo',
        'Priya', 'Arjun', 'Mei', 'Wei', 'Hiroshi', 'Fatima', 'Omar', 'Ingrid', 'Amara', 'Kofi', 'Elena',
        'Nadia', 'José', 'Zoë', 'Søren', 'Aoife', 'Tomás', 'Renée'
    };
    private static final List<String> LAST_NAMES = new List<String>{
        'Smith', 'Nguyen', 'Patel', 'Kim', 'Chen', 'Williams', 'Brown', 'Taylor', 'Wilson', 'Martin',
        'Anderson', 'Thompson', 'Harris', 'Clarke', 'Kowalski', 'Novak', 'Rossi', 'Silva', 'Haddad',
        'Okafor', 'Yamamoto', 'Larsen', 'Dubois', 'Fischer', 'Singh', 'O\'Brien', 'Müller', 'García',
        'van der Berg', 'Ó Súilleabháin'
    };
    private static final List<String> COMPANY_A = new List<String>{
        'Blue', 'Northern', 'Silver', 'Granite', 'Coastal', 'Summit', 'Bright', 'Iron', 'Golden', 'Red Gum',
        'Pacific', 'Harbour', 'Evergreen', 'Quantum', 'Cobalt', 'Wattle', 'Juniper', 'Basalt'
    };
    private static final List<String> COMPANY_B = new List<String>{
        'Harbor', 'Peak', 'River', 'Field', 'Bridge', 'Forge', 'Labs', 'Works', 'Systems', 'Ventures',
        'Analytics', 'Logistics', 'Foods', 'Health', 'Energy', 'Robotics', 'Textiles', 'Freight'
    };
    private static final List<String> COMPANY_SUFFIX = new List<String>{
        'Pty Ltd', 'Inc.', 'LLC', 'Ltd', 'Group', '& Co.', 'GmbH', 'Holdings'
    };
    private static final List<String> STREET_NAMES = new List<String>{
        'George', 'Collins', 'Market', 'Queen', 'King', 'Elizabeth', 'Main', 'Harbour', 'Station', 'Park',
        'Victoria', 'High', 'Church', 'Mill', 'Bay'
    };
    private static final List<String> STREET_TYPES = new List<String>{ 'St', 'Rd', 'Ave', 'Blvd', 'Lane', 'Parade' };
    private static final List<String> TITLES = new List<String>{
        'CEO', 'CFO', 'CTO', 'VP Sales', 'VP Operations', 'Head of IT', 'Procurement Manager', 'Operations Manager',
        'Finance Director', 'Office Manager', 'Software Engineer', 'Data Analyst', 'Account Executive', 'Buyer'
    };
    private static final List<String> DEPARTMENTS = new List<String>{
        'Executive', 'Finance', 'IT', 'Operations', 'Procurement', 'Sales', 'Marketing', 'Engineering', 'Support'
    };
    private static final List<String> OPP_KINDS = new List<String>{
        'New Business', 'Renewal', 'Expansion', 'Pilot', 'Upsell', 'Services', 'Multi-year Deal'
    };
    private static final List<String> NEXT_STEPS = new List<String>{
        'Send revised quote', 'Book technical demo', 'Legal review', 'Exec sponsor call', 'Security questionnaire'
    };
    private static final List<String> CASE_SUBJECTS = new List<String>{
        'Cannot log in after password reset', 'Invoice shows wrong amount', 'Integration sync failing',
        'Request for training materials', 'Feature request: bulk export', 'Device not powering on',
        'Slow report performance', 'Change billing contact', 'Data import errors', 'Licence renewal question'
    };
    private static final List<String> TASK_SUBJECTS = new List<String>{
        'Call', 'Send follow-up email', 'Prepare proposal', 'Check in on onboarding', 'Send contract',
        'Schedule QBR', 'Update forecast'
    };
    private static final List<String> EVENT_SUBJECTS = new List<String>{
        'Discovery meeting', 'Product demo', 'Pricing review', 'Executive briefing', 'Onsite workshop'
    };
    private static final List<String> LOREM = new List<String>{
        'Customer asked for a revised quote before the end of the quarter.',
        'Discussed rollout timeline; IT needs two weeks for security review.',
        'Budget approved in principle, waiting on procurement sign-off.',
        'They are comparing us with two other vendors.',
        'Follow up after the board meeting next month.',
        'Main contact is moving to a new role; handover pending.',
        'Requested references from customers in the same industry.',
        'Usage has grown steadily since the last renewal.',
        'Raised concerns about data residency and backup retention.',
        'Positive feedback on the support team response times.',
        'Needs integration with their existing ERP system.',
        'Wants a phased rollout starting with the finance team.'
    };
}
