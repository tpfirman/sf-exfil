@IsTest
private class SfxSeedDataTest {
    private static final String ACCOUNT_LIKE = SfxSeedData.ACCOUNT_PREFIX + '%';
    private static final String EMAIL_LIKE = '%@' + SfxSeedData.EMAIL_DOMAIN;

    private static SfxSeedData.Options small(Integer accounts) {
        SfxSeedData.Options o = new SfxSeedData.Options();
        o.accounts = accounts;
        o.skipStorageCheck = true;
        return o;
    }

    /**
     * Cleanup tests seed without opportunities. Tests run against the org's real validation
     * rules, and some orgs have Account rules on an Opportunity roll-up (e.g. the Trailhead
     * Minimum_Spending_Validation) that block opportunity deletes. That is org configuration,
     * not a cleanup bug, and it shouldn't stop the classes deploying.
     */
    private static SfxSeedData.Options withoutOpportunities(Integer accounts) {
        SfxSeedData.Options o = small(accounts);
        o.opportunitiesPerAccount = 0;
        return o;
    }

    @IsTest
    static void batchCreatesLinkedRecords() {
        Test.startTest();
        SfxSeedData.run(small(4));
        Test.stopTest();

        Assert.areEqual(4, [SELECT COUNT() FROM Account WHERE AccountNumber LIKE :ACCOUNT_LIKE]);
        Assert.areEqual(12, [SELECT COUNT() FROM Contact WHERE Account.AccountNumber LIKE :ACCOUNT_LIKE]);
        Assert.areEqual(8, [SELECT COUNT() FROM Opportunity WHERE Account.AccountNumber LIKE :ACCOUNT_LIKE]);
        Assert.areEqual(16, [SELECT COUNT() FROM OpportunityLineItem WHERE Opportunity.Account.AccountNumber LIKE :ACCOUNT_LIKE]);
        Assert.areEqual(8, [SELECT COUNT() FROM OpportunityContactRole WHERE Opportunity.Account.AccountNumber LIKE :ACCOUNT_LIKE]);
        Assert.areEqual(8, [SELECT COUNT() FROM Case WHERE Account.AccountNumber LIKE :ACCOUNT_LIKE]);
        Assert.areEqual(8, [SELECT COUNT() FROM Lead WHERE Email LIKE :EMAIL_LIKE]);
        Assert.areEqual(4, [SELECT COUNT() FROM Asset WHERE Account.AccountNumber LIKE :ACCOUNT_LIKE]);

        Set<Id> accountIds = new Map<Id, Account>([SELECT Id FROM Account WHERE AccountNumber LIKE :ACCOUNT_LIKE]).keySet();
        Assert.areEqual(4, [SELECT COUNT() FROM ContentDocumentLink WHERE LinkedEntityId IN :accountIds]);
    }

    @IsTest
    static void runNowThenCleanupRemovesSeedData() {
        Test.startTest();
        Map<String, Integer> made = SfxSeedData.runNow(withoutOpportunities(2));
        Integer removed = SfxSeedCleanup.runNow();
        Test.stopTest();

        Assert.areEqual(2, made.get('Account'));
        Assert.isTrue(removed > 0);
        Map<String, Integer> left = SfxSeedCleanup.remaining();
        // Products are shared setup; they go once nothing references them, so ignore them here.
        left.remove('Product2');
        Assert.areEqual(new Map<String, Integer>(), left, 'seed records left after cleanup');
        Assert.areEqual(0, [SELECT COUNT() FROM Account WHERE AccountNumber LIKE :ACCOUNT_LIKE]);
        Assert.areEqual(0, [SELECT COUNT() FROM Lead WHERE Email LIKE :EMAIL_LIKE]);
        String titleLike = SfxSeedData.NAME_PREFIX + '%';
        Assert.areEqual(0, [SELECT COUNT() FROM ContentDocument WHERE Title LIKE :titleLike]);
    }

    @IsTest
    static void cleanupBatchStepDeletesAccounts() {
        // Only the Account step runs here, and an account with cases can't be deleted (the full
        // chain deletes cases first), so seed none.
        SfxSeedData.Options o = withoutOpportunities(2);
        o.casesPerAccount = 0;
        SfxSeedData.runNow(o);
        Assert.isTrue(SfxSeedCleanup.STEPS[SfxSeedCleanup.ACCOUNT_STEP].contains('FROM Account '));

        Test.startTest();
        Database.executeBatch(new SfxSeedCleanup(SfxSeedCleanup.ACCOUNT_STEP, false), 200);
        Test.stopTest();

        Assert.areEqual(0, [SELECT COUNT() FROM Account WHERE AccountNumber LIKE :ACCOUNT_LIKE]);
        Assert.isFalse(SfxSeedCleanup.remaining().containsKey('Account'));
    }

    @IsTest
    static void allowsOnlyNonProductionOrgs() {
        Assert.isFalse(SfxSeedData.isAllowedOrg(false, 'Enterprise Edition'));
        Assert.isFalse(SfxSeedData.isAllowedOrg(null, 'Unlimited Edition'));
        Assert.isTrue(SfxSeedData.isAllowedOrg(true, 'Enterprise Edition'));
        Assert.isTrue(SfxSeedData.isAllowedOrg(false, 'Developer Edition'));
    }

    @IsTest
    static void rejectsBadOptions() {
        try {
            SfxSeedData.run(small(0));
            Assert.fail('expected a SeedException');
        } catch (SfxSeedData.SeedException e) {
            Assert.isTrue(e.getMessage().contains('accounts'));
        }
    }
}
