import React, { useState, useEffect, useCallback, useMemo } from 'react';
import {
  View,
  Text,
  StyleSheet,
  ScrollView,
  SafeAreaView,
  TouchableOpacity,
  Alert,
  ActivityIndicator,
  Switch,
  RefreshControl,
  Share,
} from 'react-native';
import useRefresh from '../hooks/useRefresh';
import { useNavigation, useRoute, RouteProp } from '@react-navigation/native';
import { NativeStackNavigationProp } from '@react-navigation/native-stack';
import { useSubscriptionStore, useSettingsStore } from '../store';
import { currencyService } from '../services/currencyService';
import { formatCurrency } from '../utils/formatting';
import { colors, spacing, typography } from '../utils/constants';
import { getCategoryIcon } from '../utils/subscriptionHelpers';
import { RootStackParamList } from '../navigation/types';
import { useGroupStore } from '../store/groupStore';
import { validateSubscriptionId } from '../utils/deepLinkValidator';
import { accountService } from '../services/accountService';
import { useAuthStore } from '../store/authStore';
import { useInvoiceStore } from '../store/invoiceStore';

// Components
import { Button } from '../components/common/Button';
import { Card } from '../components/common/Card';
import { ScreenTransition, SharedElement } from '../components/common/SharedElement';

type SubscriptionDetailRouteProp = RouteProp<RootStackParamList, 'SubscriptionDetail'>;
type NavigationProp = NativeStackNavigationProp<RootStackParamList>;

const SubscriptionDetailScreen: React.FC = () => {
  const navigation = useNavigation<NavigationProp>();
  const route = useRoute<SubscriptionDetailRouteProp>();
  const validation = validateSubscriptionId(route.params?.id);
  const id = route.params?.id;

  const { subscriptions, toggleSubscriptionStatus, updateSubscription, recordBillingOutcome } =
    useSubscriptionStore();
  const groupStore = useGroupStore();
  const groups = useMemo(
    () =>
      groupStore.groupId
        ? [
            {
              groupId: groupStore.groupId,
              members: groupStore.members,
              maxSeats: groupStore.maxSeats,
              name: 'Group',
              planSharingRules: {
                seatLimit: groupStore.maxSeats,
                ownerPaysForMembers: true,
              },
            },
          ]
        : [],
    [groupStore]
  );
  const { preferredCurrency, exchangeRates } = useSettingsStore();
  const isAuthenticated = useAuthStore((state) => state.isAuthenticated);
  const region = useInvoiceStore((state) => state.config.defaultRegion);
  const rates = exchangeRates?.rates || {};

  const subscription = useMemo(() => subscriptions?.find((s) => s.id === id), [id, subscriptions]);
  const subscriptionGroup = useMemo(
    () => groups.find((g) => g.groupId === subscription?.groupId),
    [groups, subscription?.groupId]
  );

  const [loading, setLoading] = useState(!subscription);
  const [guestLinks, setGuestLinks] = useState<
    Array<{ id: string; expiresAt: string; revokedAt: string | null }>
  >([]);

  const { refreshing, refresh } = useRefresh();

  useEffect(() => {
    if (!validation.isValid) {
      navigation.replace('NotFound', { reason: validation.error });
    }
  }, [navigation, validation.error, validation.isValid]);

  useEffect(() => {
    if (subscription) {
      setLoading(false);
    }
  }, [subscription]);

  const refreshGuestLinks = useCallback(async () => {
    if (!subscription || !isAuthenticated) {
      setGuestLinks([]);
      return;
    }
    try {
      const links = await accountService.listGuestLinks(subscription.id);
      setGuestLinks(
        links.map(({ id: linkId, expiresAt, revokedAt }) => ({
          id: linkId,
          expiresAt,
          revokedAt,
        }))
      );
    } catch (error) {
      Alert.alert(
        'Guest links unavailable',
        error instanceof Error ? error.message : 'Could not load guest links.'
      );
    }
  }, [isAuthenticated, subscription]);

  useEffect(() => {
    void refreshGuestLinks();
  }, [refreshGuestLinks]);

  const handleEdit = useCallback(() => {
    if (subscription) {
      navigation.navigate('EditSubscription', { id: subscription.id });
    }
  }, [subscription, navigation]);

  const handleShare = useCallback(async () => {
    if (!subscription) return;
    try {
      await Share.share({
        message: `Check out my subscription to ${subscription.name} on SubTrackr!`,
      });
    } catch (error) {
      console.error('Error sharing:', error);
    }
  }, [subscription]);

  const handleCreateGuestLink = useCallback(async () => {
    if (!subscription) return;
    if (!isAuthenticated) {
      Alert.alert('Sign in required', 'Sign in to create a revocable guest link.');
      return;
    }
    try {
      const link = await accountService.createGuestLink(subscription.id, region);
      await Share.share({
        message: `Read-only access to ${subscription.name} on SubTrackr (expires ${new Date(
          link.expiresAt
        ).toLocaleDateString()}): ${link.url}`,
      });
      await refreshGuestLinks();
    } catch (error) {
      Alert.alert(
        'Could not create guest link',
        error instanceof Error ? error.message : 'Please try again.'
      );
    }
  }, [isAuthenticated, refreshGuestLinks, region, subscription]);

  const handleRevokeGuestLink = useCallback(
    async (linkId: string) => {
      try {
        await accountService.revokeGuestLink(linkId);
        await refreshGuestLinks();
      } catch (error) {
        Alert.alert(
          'Could not revoke guest link',
          error instanceof Error ? error.message : 'Please try again.'
        );
      }
    },
    [refreshGuestLinks]
  );

  const handlePauseResume = useCallback(async () => {
    if (!subscription) return;
    try {
      await toggleSubscriptionStatus(subscription.id);
      Alert.alert(
        'Status Updated',
        `Subscription is now ${!subscription.isActive ? 'active' : 'paused'}.`
      );
    } catch (error) {
      Alert.alert('Error', 'Failed to update contract status');
    }
  }, [subscription, toggleSubscriptionStatus]);

  const handleStartCancellation = useCallback(() => {
    if (subscription) {
      navigation.navigate('CancellationFlow', {
        subscriptionId: subscription.id,
      });
    }
  }, [subscription, navigation]);

  const handleCryptoPayment = useCallback(() => {
    if (subscription) {
      navigation.navigate('CryptoPayment', {
        subscriptionId: subscription.id,
      });
    }
  }, [subscription, navigation]);

  if (loading) {
    return (
      <View style={styles.loadingContainer}>
        <ActivityIndicator size="large" color={colors.primary} />
      </View>
    );
  }

  if (!validation.isValid) {
    return null;
  }

  if (!subscription) {
    return (
      <SafeAreaView style={styles.container}>
        <View style={styles.errorContainer}>
          <Text style={styles.errorText}>Subscription Record Missing</Text>
          <Button title="Go Back" onPress={() => navigation.goBack()} />
        </View>
      </SafeAreaView>
    );
  }

  return (
    <SafeAreaView style={styles.container} testID="subscription-detail-screen">
      <ScreenTransition type="slide" duration={400}>
        <ScrollView
          style={styles.scrollView}
          contentContainerStyle={styles.scrollContent}
          refreshControl={
            <RefreshControl
              refreshing={refreshing}
              onRefresh={() => {
                refresh({
                  clearBefore: () => {
                    useSubscriptionStore.setState({ subscriptions: [] });
                  },
                  fetcher: () => useSubscriptionStore.getState().fetchSubscriptions(),
                });
              }}
            />
          }>
          {/* Header */}
          <View style={styles.header}>
            <TouchableOpacity
              style={styles.backIcon}
              onPress={() => navigation.goBack()}
              accessibilityRole="button"
              accessibilityLabel="Go back"
              hitSlop={{ top: 8, bottom: 8, left: 8, right: 8 }}>
              <Text style={styles.backIconText}>←</Text>
            </TouchableOpacity>
            <Text style={styles.title} accessibilityRole="header">
              Subscription Details
            </Text>
            <TouchableOpacity
              onPress={handleEdit}
              style={styles.editButton}
              accessibilityRole="button"
              accessibilityLabel="Edit subscription"
              testID="edit-subscription-button">
              <Text style={styles.editButtonText}>Edit</Text>
            </TouchableOpacity>
          </View>

          {/* Main Info Card */}
          <Card style={styles.mainCard}>
            <View style={styles.nameRow}>
              <Text style={styles.categoryIcon}>{getCategoryIcon(subscription.category)}</Text>
              <View style={styles.nameContainer}>
                <SharedElement id={`subscription-${subscription.id}-name`}>
                  <Text style={styles.subscriptionName}>{subscription.name}</Text>
                </SharedElement>
                <Text style={styles.categoryText}>
                  {subscription.category.charAt(0).toUpperCase() + subscription.category.slice(1)}
                </Text>
              </View>
            </View>

            {subscription.description && (
              <Text style={styles.description}>{subscription.description}</Text>
            )}
          </Card>

          {/* Price Card */}
          <Card style={styles.priceCard}>
            <Text style={styles.sectionTitle}>Pricing</Text>
            <View style={styles.priceRow}>
              <View style={styles.priceItem}>
                <Text style={styles.priceLabel}>Amount</Text>
                <Text style={styles.priceValue}>
                  {formatCurrency(
                    currencyService.convert(
                      subscription.price,
                      subscription.currency,
                      preferredCurrency,
                      rates
                    ),
                    preferredCurrency
                  )}
                </Text>
                {subscription.currency !== preferredCurrency && (
                  <Text style={styles.originalPriceDetail}>
                    Original: {formatCurrency(subscription.price, subscription.currency)}
                  </Text>
                )}
              </View>

              <View style={styles.priceItem}>
                <Text style={styles.priceLabel}>Billing Cycle</Text>
                <Text style={styles.priceValue} testID="subscription-billing-cycle-value">
                  {subscription.billingCycle.charAt(0).toUpperCase() +
                    subscription.billingCycle.slice(1)}
                </Text>
              </View>
            </View>
            <View style={styles.nextBillingRow}>
              <Text style={styles.priceLabel}>Next Billing Date</Text>
              <Text style={styles.nextBillingDate}>
                {new Date(subscription.nextBillingDate).toLocaleDateString('en-US', {
                  weekday: 'long',
                  year: 'numeric',
                  month: 'long',
                  day: 'numeric',
                })}
              </Text>
            </View>
          </Card>

          {subscriptionGroup ? (
            <Card style={styles.standardCard}>
              <Text style={styles.sectionTitle}>Group plan</Text>
              <View style={styles.dataRow}>
                <Text style={styles.dataLabel}>Group</Text>
                <Text style={styles.dataValue}>{subscriptionGroup.name}</Text>
              </View>
              <View style={styles.dataRow}>
                <Text style={styles.dataLabel}>Seats</Text>
                <Text style={styles.dataValue}>
                  {subscriptionGroup.members.length}/{subscriptionGroup.planSharingRules.seatLimit}
                </Text>
              </View>
              <View style={styles.dataRow}>
                <Text style={styles.dataLabel}>Billing</Text>
                <Text style={styles.dataValue}>
                  {subscriptionGroup.planSharingRules.ownerPaysForMembers
                    ? 'Consolidated'
                    : 'Member split'}
                </Text>
              </View>
            </Card>
          ) : null}

          {/* Notifications */}
          <Card style={styles.statusCard}>
            <Text style={styles.sectionTitle}>Billing notifications</Text>
            <Text style={styles.notificationSubtext}>
              Renewal reminders (1 day before, or 1 hour if due sooner) and charge alerts
            </Text>
            <View style={styles.switchRow}>
              <Text style={styles.switchLabel}>Enabled for this subscription</Text>
              <Switch
                value={subscription.notificationsEnabled !== false}
                onValueChange={(value) =>
                  updateSubscription(subscription.id, { notificationsEnabled: value })
                }
                trackColor={{ false: colors.border, true: colors.primary }}
                thumbColor={colors.text}
              />
            </View>
            <Text style={styles.simulateSectionTitle}>Test charge alerts (local only)</Text>
            <View style={styles.simulateRow}>
              <TouchableOpacity
                onPress={() => void recordBillingOutcome(subscription.id, 'success')}
                style={styles.simulateLink}
                testID="simulate-charge-success-button">
                <Text style={styles.simulateLinkText}>Simulate successful charge</Text>
              </TouchableOpacity>
              <TouchableOpacity
                onPress={() => void recordBillingOutcome(subscription.id, 'failed')}
                style={styles.simulateLink}
                testID="simulate-charge-failed-button">
                <Text style={styles.simulateLinkTextDanger}>Simulate failed charge</Text>
              </TouchableOpacity>
            </View>
          </Card>

          {/* Gas & Network Status (Stellar/Soroban specific) */}
          <Card style={styles.standardCard}>
            <Text style={styles.sectionTitle}>Network & Gas</Text>
            <View style={styles.dataRow}>
              <Text style={styles.dataLabel}>Gas Budget</Text>
              <Text style={styles.dataValue}>
                {subscription.gasBudget?.toFixed(4) || '0.0500'} XLM
              </Text>
            </View>
            <View style={styles.dataRow}>
              <Text style={styles.dataLabel}>Total Spent</Text>
              <Text style={styles.dataValue}>
                {subscription.totalGasSpent?.toFixed(4) || '0.0000'} XLM
              </Text>
            </View>
          </Card>

          {/* Action Management */}
          <View style={styles.actionsContainer}>
            <Text style={styles.actionSectionTitle}>Subscription Management</Text>

            <Button
              title="Share Subscription"
              onPress={handleShare}
              variant="outline"
              style={styles.actionButton}
            />

            <Button
              title="Create read-only guest link"
              onPress={handleCreateGuestLink}
              variant="outline"
              style={styles.actionButton}
            />
            {guestLinks
              .filter(
                (link) => !link.revokedAt && new Date(link.expiresAt).getTime() > Date.now()
              )
              .map((link) => (
                <View key={link.id} style={styles.guestLinkRow}>
                  <Text style={styles.guestLinkExpiry}>
                    Guest link expires {new Date(link.expiresAt).toLocaleDateString()}
                  </Text>
                  <Button
                    title="Revoke"
                    onPress={() => handleRevokeGuestLink(link.id)}
                    variant="danger"
                    size="small"
                  />
                </View>
              ))}

            {subscription.isCryptoEnabled && (
              <Button
                title="Crypto Payment"
                onPress={handleCryptoPayment}
                variant="primary"
                style={styles.actionButton}
              />
            )}

            <Button
              title={subscription.isActive ? 'Pause Subscription' : 'Resume Subscription'}
              onPress={handlePauseResume}
              variant="secondary"
              style={styles.actionButton}
              testID="pause-resume-subscription-button"
            />

            <Button
              title="Cancel Subscription"
              variant="danger"
              onPress={handleStartCancellation}
              style={styles.cancelButton}
              testID="cancel-subscription-button"
            />
          </View>
        </ScrollView>
      </ScreenTransition>
    </SafeAreaView>
  );
};

const styles = StyleSheet.create({
  container: {
    flex: 1,
    backgroundColor: colors.background,
  },
  scrollView: {
    flex: 1,
  },
  scrollContent: {
    paddingBottom: spacing.xl,
  },
  loadingContainer: {
    flex: 1,
    justifyContent: 'center',
    alignItems: 'center',
    backgroundColor: colors.background,
  },
  header: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    padding: spacing.lg,
  },
  backButton: {
    padding: spacing.sm,
  },
  backIconText: {
    fontSize: 24,
    color: colors.text,
  },
  headerTitle: {
    ...typography.h3,
    color: colors.text,
  },
  placeholder: {
    width: 40,
  },
  editButton: {
    padding: spacing.sm,
    width: 40,
    alignItems: 'flex-end',
  },
  editButtonText: {
    ...typography.body,
    color: colors.primary,
    fontWeight: '500',
  },
  backIcon: {
    padding: spacing.sm,
  },
  title: {
    ...typography.h3,
    color: colors.text,
    flex: 1,
    textAlign: 'center',
  },
  categoryIcon: {
    fontSize: 32,
    marginRight: spacing.md,
  },
  description: {
    ...typography.body,
    color: colors.textSecondary,
    marginTop: spacing.md,
  },
  priceCard: {
    marginHorizontal: spacing.lg,
    marginBottom: spacing.sm,
    padding: spacing.lg,
  },
  priceRow: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    marginBottom: spacing.md,
  },
  priceItem: {
    flex: 1,
  },
  statusCard: {
    marginHorizontal: spacing.lg,
    marginBottom: spacing.sm,
    padding: spacing.lg,
  },
  notificationSubtext: {
    ...typography.body2,
    color: colors.textSecondary,
    marginBottom: spacing.md,
  },
  switchLabel: {
    ...typography.body,
    color: colors.text,
    flex: 1,
    marginRight: spacing.md,
  },
  simulateSectionTitle: {
    ...typography.caption,
    color: colors.textSecondary,
    marginTop: spacing.md,
    marginBottom: spacing.sm,
    fontWeight: '600',
  },
  simulateRow: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: spacing.md,
  },
  simulateLink: {
    paddingVertical: spacing.sm,
  },
  simulateLinkText: {
    ...typography.body,
    color: colors.primary,
    textDecorationLine: 'underline',
  },
  simulateLinkTextDanger: {
    ...typography.body,
    color: colors.error,
    textDecorationLine: 'underline',
  },
  mainCard: {
    marginHorizontal: spacing.lg,
    marginBottom: spacing.sm,
    padding: spacing.lg,
  },
  nameRow: {
    flexDirection: 'row',
    alignItems: 'center',
  },
  categoryIconText: {
    fontSize: 40,
    marginRight: spacing.md,
  },
  nameContainer: {
    flex: 1,
  },
  subscriptionName: {
    ...typography.h2,
    color: colors.text,
  },
  categoryText: {
    ...typography.caption,
    color: colors.textSecondary,
    textTransform: 'uppercase',
  },
  statusIndicator: {
    width: 12,
    height: 12,
    borderRadius: 6,
  },
  bgSuccess: {
    backgroundColor: colors.success,
  },
  bgPaused: {
    backgroundColor: colors.warning,
  },
  sectionRow: {
    flexDirection: 'row',
    marginHorizontal: spacing.lg,
    marginBottom: spacing.sm,
  },
  flexCard: {
    flex: 1,
    padding: spacing.md,
    alignItems: 'center',
  },
  priceLabel: {
    ...typography.caption,
    color: colors.textSecondary,
    marginBottom: spacing.xs,
  },
  priceValue: {
    ...typography.h3,
    color: colors.text,
  },
  originalPriceDetail: {
    ...typography.caption,
    color: colors.textSecondary,
    marginTop: spacing.xs,
  },
  nextBillingRow: {
    borderTopWidth: 1,
    borderTopColor: colors.border,
    paddingTop: spacing.md,
  },
  nextBillingDate: {
    ...typography.body,
    color: colors.accent,
    fontWeight: '600',
    marginTop: spacing.xs,
  },
  marginRight: {
    marginRight: spacing.sm,
  },
  standardCard: {
    marginHorizontal: spacing.lg,
    marginBottom: spacing.sm,
    padding: spacing.md,
  },
  sectionTitle: {
    ...typography.caption,
    color: colors.textSecondary,
    marginBottom: spacing.md,
    fontWeight: 'bold',
  },
  dataRow: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    marginBottom: spacing.xs,
  },
  dataLabel: {
    ...typography.body,
    color: colors.textSecondary,
  },
  dataValue: {
    ...typography.body,
    color: colors.text,
    fontWeight: '600',
  },
  switchRow: {
    flexDirection: 'row',
    alignItems: 'center',
  },
  switchTitle: {
    ...typography.body,
    fontWeight: '700',
    color: colors.text,
  },
  switchSubtext: {
    ...typography.caption,
    color: colors.textSecondary,
  },
  actionsContainer: {
    marginTop: spacing.lg,
    paddingHorizontal: spacing.lg,
  },
  actionSectionTitle: {
    ...typography.h3,
    marginBottom: spacing.md,
    color: colors.text,
  },
  actionButton: {
    marginBottom: spacing.sm,
  },
  guestLinkRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    marginBottom: spacing.sm,
  },
  guestLinkExpiry: {
    ...typography.caption,
    color: colors.textSecondary,
    flex: 1,
  },
  cancelButton: {
    marginTop: spacing.md,
  },
  errorContainer: {
    flex: 1,
    justifyContent: 'center',
    alignItems: 'center',
    padding: spacing.xl,
  },
  errorText: {
    ...typography.h3,
    color: colors.text,
    marginBottom: spacing.lg,
  },
});

export default SubscriptionDetailScreen;
