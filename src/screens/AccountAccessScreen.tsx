import React, { useState } from 'react';
import { Alert, SafeAreaView, StyleSheet, Text, TextInput, View } from 'react-native';
import { Button } from '../components/common/Button';
import { accountService } from '../services/accountService';
import { useAuthStore } from '../store/authStore';
import { useUserStore } from '../store/userStore';
import { useInvoiceStore } from '../store/invoiceStore';
import { useNotificationPreferencesStore } from '../store/notificationPreferencesStore';
import { colors, spacing, typography } from '../utils/constants';

const AccountAccessScreen: React.FC = () => {
  const [email, setEmail] = useState('');
  const [name, setName] = useState('');
  const [password, setPassword] = useState('');
  const [verificationToken, setVerificationToken] = useState('');
  const [isRegistering, setIsRegistering] = useState(false);
  const [verificationPending, setVerificationPending] = useState(false);
  const [loading, setLoading] = useState(false);
  const user = useAuthStore((state) => state.userId);
  const region = useInvoiceStore((state) => state.config.defaultRegion);

  const finishSignIn = (account: Awaited<ReturnType<typeof accountService.signIn>>) => {
    useNotificationPreferencesStore
      .getState()
      .updatePreferences({ emailRemindersEnabled: account.emailRemindersEnabled });
    useUserStore.getState().setUser({
      id: account.id,
      email: account.email,
      name: account.name,
      preferences: {
        pushEnabled: true,
        emailEnabled: account.emailRemindersEnabled,
        billingReminders: true,
        cryptoUpdates: true,
        spendingAlerts: true,
      },
      createdAt: new Date(),
      updatedAt: new Date(),
    });
    setPassword('');
    Alert.alert('Account ready', `Signed in as ${account.email}.`);
  };

  const handleSubmit = async () => {
    setLoading(true);
    try {
      if (isRegistering) {
        await accountService.register(email, name, password, region);
        setVerificationPending(true);
        Alert.alert('Verify your email', 'Enter the verification code sent to your email address.');
        return;
      }
      finishSignIn(await accountService.signIn(email, password));
    } catch (error) {
      Alert.alert(
        'Account request failed',
        error instanceof Error ? error.message : 'Please try again.'
      );
    } finally {
      setLoading(false);
    }
  };

  const handleVerify = async () => {
    setLoading(true);
    try {
      await accountService.verifyEmail(verificationToken.trim());
      finishSignIn(await accountService.signIn(email, password));
      setVerificationPending(false);
      setVerificationToken('');
    } catch (error) {
      Alert.alert(
        'Verification failed',
        error instanceof Error ? error.message : 'Please check the code and try again.'
      );
    } finally {
      setLoading(false);
    }
  };

  const handleResendVerification = async () => {
    setLoading(true);
    try {
      await accountService.resendVerification(email);
      Alert.alert('Verification sent', 'If the account needs verification, a new code was sent.');
    } catch (error) {
      Alert.alert(
        'Could not resend code',
        error instanceof Error ? error.message : 'Please try again later.'
      );
    } finally {
      setLoading(false);
    }
  };

  const handleSignOut = () => {
    useAuthStore.getState().signOut();
    useUserStore.getState().setUser(null);
    useNotificationPreferencesStore
      .getState()
      .updatePreferences({ emailRemindersEnabled: false });
    Alert.alert('Signed out', 'Your account token was removed from this device.');
  };

  return (
    <SafeAreaView style={styles.container}>
      <View style={styles.content}>
        <Text style={styles.title}>SubTrackr account</Text>
        {user ? (
          <>
            <Text style={styles.subtitle}>Signed in. Subscription sync and guest links are enabled.</Text>
            <Button title="Sign out" onPress={handleSignOut} variant="outline" />
          </>
        ) : (
          <>
            <Text style={styles.subtitle}>
              {verificationPending
                ? `Enter the verification code sent to ${email}.`
                : isRegistering
                  ? 'Create an account to sync subscriptions.'
                  : 'Sign in to sync subscriptions.'}
            </Text>
            {verificationPending ? (
              <>
                <TextInput
                  value={verificationToken}
                  onChangeText={setVerificationToken}
                  placeholder="Email verification code"
                  placeholderTextColor={colors.textSecondary}
                  style={styles.input}
                  autoCapitalize="none"
                  accessibilityLabel="Email verification code"
                />
                <Button
                  title="Verify email and sign in"
                  onPress={handleVerify}
                  loading={loading}
                  disabled={loading || !verificationToken.trim() || !password}
                />
                <Button
                  title="Resend verification code"
                  onPress={handleResendVerification}
                  loading={loading}
                  variant="outline"
                  style={styles.secondaryButton}
                />
              </>
            ) : (
              <>
                {isRegistering && (
                  <TextInput
                    value={name}
                    onChangeText={setName}
                    placeholder="Name"
                    placeholderTextColor={colors.textSecondary}
                    style={styles.input}
                    autoCapitalize="words"
                    accessibilityLabel="Name"
                  />
                )}
                <TextInput
                  value={email}
                  onChangeText={setEmail}
                  placeholder="Email"
                  placeholderTextColor={colors.textSecondary}
                  style={styles.input}
                  keyboardType="email-address"
                  autoCapitalize="none"
                  autoComplete="email"
                  accessibilityLabel="Email"
                />
                <TextInput
                  value={password}
                  onChangeText={setPassword}
                  placeholder="Password (12 characters minimum)"
                  placeholderTextColor={colors.textSecondary}
                  style={styles.input}
                  secureTextEntry
                  autoCapitalize="none"
                  accessibilityLabel="Password"
                />
                <Button
                  title={isRegistering ? 'Create account' : 'Sign in'}
                  onPress={handleSubmit}
                  loading={loading}
                  disabled={loading || !email || !password || (isRegistering && !name.trim())}
                />
                <Button
                  title={isRegistering ? 'I already have an account' : 'Create an account'}
                  onPress={() => setIsRegistering((current) => !current)}
                  variant="outline"
                  style={styles.secondaryButton}
                />
              </>
            )}
          </>
        )}
      </View>
    </SafeAreaView>
  );
};

const styles = StyleSheet.create({
  container: { flex: 1, backgroundColor: colors.background },
  content: { flex: 1, justifyContent: 'center', padding: spacing.lg },
  title: { ...typography.h2, color: colors.text, marginBottom: spacing.sm },
  subtitle: { ...typography.body, color: colors.textSecondary, marginBottom: spacing.lg },
  input: {
    ...typography.body,
    color: colors.text,
    borderWidth: 1,
    borderColor: colors.border,
    borderRadius: 8,
    padding: spacing.md,
    marginBottom: spacing.md,
  },
  secondaryButton: { marginTop: spacing.sm },
});

export default AccountAccessScreen;
