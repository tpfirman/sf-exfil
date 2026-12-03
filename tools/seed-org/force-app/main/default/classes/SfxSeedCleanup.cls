/**
 * Deletes everything SfxSeedData created (and empties it from the recycle bin).
 * Only touches records carrying the seed markers; refuses to run in production.
 *
 *   SfxSeedCleanup.run();        // batch chain, any volume; logs what is left at the end
 *   SfxSeedCleanup.runNow();     // synchronous, small volumes; re-run until it returns 0
 *   SfxSeedCleanup.remaining();  // seed records still present, per object
 *
 * Deletes that fail are skipped and logged (WARN "could not delete"), never retried.
 * Known blocker: an Account validation rule that depends on a roll-up of Opportunity
 * (e.g. the Trailhead "Minimum_Spending_Validation" rule on Support_tier__c) rejects the
 * roll-up change when opportunities are deleted. Deactivate the rule, then re-run cleanup.
 */
public with sharing class SfxSeedCleanup implements Database.Batchable<SObject> {
    private static final String ACCOUNT_LIKE = '\'' + SfxSeedData.ACCOUNT_PREFIX + '%\'';

    // Children before parents. Opportunities must go before their accounts: Salesforce refuses
    // to delete an account that has Closed Won opportunities.
    @TestVisible
    private static final Integer ACCOUNT_STEP = 6;
    @TestVisible
    private static final List<String> STEPS = new List<String>{
        'SELECT Id FROM ContentDocument WHERE Title LIKE \'' + SfxSeedData.NAME_PREFIX + '%\'',
        'SELECT Id FROM Case WHERE Account.AccountNumber LIKE ' + ACCOUNT_LIKE,
        'SELECT Id FROM Opportunity WHERE Account.AccountNumber LIKE ' + ACCOUNT_LIKE,
        'SELECT Id FROM Contract WHERE Account.AccountNumber LIKE ' + ACCOUNT_LIKE,
        'SELECT Id FROM Asset WHERE Account.AccountNumber LIKE ' + ACCOUNT_LIKE,
        'SELECT Id FROM Contact WHERE Account.AccountNumber LIKE ' + ACCOUNT_LIKE,
        'SELECT Id FROM Account WHERE AccountNumber LIKE ' + ACCOUNT_LIKE,
        'SELECT Id FROM Lead WHERE Email LIKE \'%@' + SfxSeedData.EMAIL_DOMAIN + '\'',
        'SELECT Id FROM Campaign WHERE Name LIKE \'' + SfxSeedData.NAME_PREFIX + '%\'',
        'SELECT Id FROM Product2 WHERE ProductCode LIKE \'' + SfxSeedData.PRODUCT_PREFIX + '%\''
    };

    private final Integer step;
    private final Boolean chain;

    public SfxSeedCleanup() {
        this(0, true);
    }

    /** chain = false runs just this step (tests can't run chained batches). */
    @TestVisible
    private SfxSeedCleanup(Integer step, Boolean chain) {
        this.step = step;
        this.chain = chain;
    }

    public static Id run() {
        SfxSeedData.assertNotProduction();
        return Database.executeBatch(new SfxSeedCleanup(0, true), 200);
    }

    /** Deletes up to 1000 records per object in this transaction. Returns how many were deleted. */
    public static Integer runNow() {
        SfxSeedData.assertNotProduction();
        Integer total = 0;
        for (String q : STEPS) {
            total += purge(Database.query(q + ' LIMIT 1000'));
        }
        logRemaining();
        return total;
    }

    /** Seed records still present, per object (only objects with a non-zero count). */
    public static Map<String, Integer> remaining() {
        Map<String, Integer> left = new Map<String, Integer>();
        for (String q : STEPS) {
            Integer n = Database.countQuery(q.replaceFirst('SELECT Id ', 'SELECT COUNT() '));
            if (n > 0) {
                left.put(q.substringBetween('FROM ', ' WHERE'), n);
            }
        }
        return left;
    }

    public Database.QueryLocator start(Database.BatchableContext bc) {
        return Database.getQueryLocator(STEPS[step]);
    }

    public void execute(Database.BatchableContext bc, List<SObject> scope) {
        purge(scope);
    }

    public void finish(Database.BatchableContext bc) {
        if (chain && step + 1 < STEPS.size()) {
            Database.executeBatch(new SfxSeedCleanup(step + 1, true), 200);
        } else {
            logRemaining();
        }
    }

    private static void logRemaining() {
        Map<String, Integer> left = remaining();
        if (left.isEmpty()) {
            System.debug(LoggingLevel.INFO, 'sf-exfil seed cleanup finished: no seed records left.');
        } else {
            System.debug(
                LoggingLevel.WARN,
                'sf-exfil seed cleanup finished, but seed records remain (see the "could not delete" warnings): ' + JSON.serialize(left)
            );
        }
    }

    private static Integer purge(List<SObject> recs) {
        if (recs.isEmpty()) {
            return 0;
        }
        List<Id> gone = new List<Id>();
        List<Database.DeleteResult> results = Database.delete(recs, false);
        for (Integer i = 0; i < results.size(); i++) {
            if (results[i].isSuccess()) {
                gone.add(recs[i].Id);
            } else {
                System.debug(LoggingLevel.WARN, 'sf-exfil seed cleanup: could not delete ' + recs[i].Id + ': ' + results[i].getErrors()[0].getMessage());
            }
        }
        if (!gone.isEmpty()) {
            try {
                Database.emptyRecycleBin(gone);
            } catch (Exception e) {
                System.debug(LoggingLevel.WARN, 'sf-exfil seed cleanup: could not empty recycle bin: ' + e.getMessage());
            }
        }
        return gone.size();
    }
}
