import { Ionicons } from '@expo/vector-icons';
import BigNumber from 'bignumber.js';
import { useRouter } from 'expo-router';
import React, { useCallback, useContext, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { ActivityIndicator, Pressable as RNPressable, ScrollView, StyleSheet, useWindowDimensions, View } from 'react-native';
import { Gesture, GestureDetector, GestureHandlerRootView } from 'react-native-gesture-handler';
import Animated, { interpolate, runOnJS, useAnimatedStyle, useSharedValue, withTiming } from 'react-native-reanimated';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import Button from '@/components/Button';
import { ThemedText } from '@/components/ThemedText';
import TransferAssetIcon from '@/components/transfer/TransferAssetIcon';
import { BackgroundExecutor, getOnchainDepositAddress } from '@/src/modules/background-executor';
import { AccountNumberContext } from '@shared/hooks/AccountNumberContext';
import { useAssetExchangeRate } from '@shared/hooks/useAssetExchangeRate';
import { AllNetworkInfos } from '@shared/models/all-network-infos';
import { getAssetInfo } from '@shared/models/asset-info';
import { sleep } from '@shared/modules/sleep';
import type { SendQuote } from '@shared/types/send-quote';
import { EXECUTION_CLAIM, TransferQuoteChangedError, type TransferExecution } from '@shared/types/transfer';
import { NETWORK_SPARK } from '@shared/types/networks';
import { useTransferFlow } from '@/src/transfer/TransferFlowContext';
import { PreparedTransfer, TransferFlowController } from '@shared/services/transfer-flow-controller';
import { supportsRecoverableFunding } from '@shared/services/transfer-capabilities';

const DISMISS_THRESHOLD = 150;
const CLAIM_OPTIONS_HEIGHT = 40 * 2; // 2 option rows

function setSharedValue(sharedValue: { value: unknown }, nextValue: unknown) {
  'worklet';
  sharedValue.value = nextValue;
}

export default function TransferConfirm() {
  const router = useRouter();
  const { height: screenHeight } = useWindowDimensions();
  const insets = useSafeAreaInsets();
  const { sendAsset, receiveAsset, quote, setQuote, setCommitted, preparedExecution, setPreparedExecution, transferService } = useTransferFlow();
  const { accountNumber } = useContext(AccountNumberContext);
  const { exchangeRate: sendRate } = useAssetExchangeRate(sendAsset);
  const { exchangeRate: receiveRate } = useAssetExchangeRate(receiveAsset);

  const [isPreparing, setIsPreparing] = useState(true);
  const [isConfirming, setIsConfirming] = useState(false);
  const [sendQuote, setSendQuote] = useState<SendQuote | undefined>();
  const [error, setError] = useState('');
  const [claimMode, setClaimMode] = useState<'auto' | 'manual'>('auto');
  const [claimExpanded, setClaimExpanded] = useState(false);
  const claimAnim = useSharedValue(0);
  const [expirySeconds, setExpirySeconds] = useState(() => (quote ? Math.max(0, quote.expiresAt - Math.floor(Date.now() / 1000)) : 0));
  const expiryInterval = useRef<ReturnType<typeof setInterval> | null>(null);
  const executionRef = useRef<TransferExecution | undefined>(undefined);
  const isConfirmingRef = useRef(false);
  const isFakeProvider = quote?.serviceName === 'Fake';
  const isNativeDeposit = quote?.serviceName === 'Native';
  const hasRecoverableFunding = supportsRecoverableFunding(quote ? transferService.getService(quote.serviceName) : undefined);
  const accountRef = useRef(accountNumber);
  const flowController = useRef<TransferFlowController | undefined>(undefined);
  useLayoutEffect(() => {
    accountRef.current = accountNumber;
    const controller = new TransferFlowController(transferService, BackgroundExecutor, accountNumber, () => accountRef.current);
    flowController.current = controller;
    return () => controller.cancel();
  }, [transferService, accountNumber]);
  const preparedTransferRef = useRef<PreparedTransfer | undefined>(undefined);
  const [needsReview, setNeedsReview] = useState(false);
  const [savedDeposit, setSavedDeposit] = useState(false);
  const isSparkDeposit = isNativeDeposit && receiveAsset ? getAssetInfo(receiveAsset).network === NETWORK_SPARK : false;

  useEffect(() => {
    if (!quote) return;
    expiryInterval.current = setInterval(() => {
      const remaining = Math.max(0, quote.expiresAt - Math.floor(Date.now() / 1000));
      setExpirySeconds(remaining);
      if (remaining === 0 && expiryInterval.current) clearInterval(expiryInterval.current);
    }, 1000);
    return () => {
      if (expiryInterval.current) clearInterval(expiryInterval.current);
    };
  }, [quote]);

  const translateY = useSharedValue(screenHeight);

  useEffect(() => {
    setSharedValue(translateY, withTiming(0, { duration: 300 }));
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  // Clear quote on unmount so going back to index doesn't reuse a consumed quote
  useEffect(() => {
    return () => {
      setQuote(undefined);
    };
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  const prepareTransfer = async (snapshot: NonNullable<typeof quote>, previous?: TransferExecution, stillVisible: () => boolean = () => true) => {
    const controller = flowController.current!;
    const depositDestination = isNativeDeposit ? previous?.depositAddress || (await getOnchainDepositAddress(getAssetInfo(snapshot.receiveAsset).network, accountNumber)) : undefined;
    const result = await controller.prepare(snapshot, previous, depositDestination);
    if (!controller.isActive() || !stillVisible()) return;
    preparedTransferRef.current = result;
    executionRef.current = result.execution;
    setPreparedExecution(result.execution);
    setSendQuote(result.sendQuote);
    setSavedDeposit(!!result.execution.signedTransaction && !result.execution.depositTxid);
    setQuote(result.quote);
    setNeedsReview(false);
    setError('');
  };

  // On mount: create shift + get send quote so everything is ready for one-tap confirm
  useEffect(() => {
    let cancelled = false;

    const prepare = async () => {
      if (!quote || !sendAsset || !receiveAsset) return;

      try {
        if (isFakeProvider) {
          const execution = preparedExecution || (await transferService.executeTransfer(quote, accountNumber, 'fake-address', 'fake-address'));
          if (cancelled || !flowController.current?.isActive()) return;
          executionRef.current = execution;
          setPreparedExecution(execution);
          return;
        }
        await prepareTransfer(quote, preparedExecution, () => !cancelled);
      } catch (e: any) {
        if (!cancelled) {
          if (e instanceof TransferQuoteChangedError) {
            setQuote(e.quote);
            setPreparedExecution(e.execution);
            setNeedsReview(true);
          }
          setError(e.message || 'Failed to prepare transfer');
        }
      } finally {
        if (!cancelled) setIsPreparing(false);
      }
    };

    prepare();
    return () => {
      cancelled = true;
    };
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  // Single confirm: commit + broadcast
  const handleConfirm = async () => {
    if (isConfirmingRef.current) return;
    isConfirmingRef.current = true;
    setIsConfirming(true);
    setError('');
    const controller = flowController.current!;
    await sleep(10);

    try {
      if (isFakeProvider) {
        const execution = executionRef.current;
        if (!execution) throw new Error('Transfer not ready. Please go back and try again.');
        if (isExpired) throw new Error('Quote has expired. Please go back and get a new quote.');
        await transferService.commitTransfer(execution);
      } else {
        if (needsReview || !preparedTransferRef.current) {
          if (!quote) throw new Error('Quote is missing');
          await prepareTransfer(quote, preparedExecution);
          return;
        }
        const prepared = preparedTransferRef.current;
        if (prepared.execution.type === EXECUTION_CLAIM) prepared.execution.autoClaim = !isSparkDeposit || claimMode === 'auto';
        await controller.confirm(prepared);
      }
      if (!controller.isActive()) return;
      setPreparedExecution(undefined);
      setCommitted(true);
      router.replace('/modals/transfer-success');
    } catch (e: any) {
      if (!controller.isActive()) return;
      // If send was already broadcast, update transfer with txid
      const execution = executionRef.current;
      if (hasRecoverableFunding) setSavedDeposit(!!execution?.signedTransaction && !execution.depositTxid);
      if (execution?.depositTxid) {
        await transferService.commitTransfer(execution);
      }
      // Clear prepared execution on failure so re-attempt starts fresh
      if (e instanceof TransferQuoteChangedError) {
        setQuote(e.quote);
        setPreparedExecution(e.execution);
        preparedTransferRef.current = undefined;
        setNeedsReview(true);
      } else if (!hasRecoverableFunding) {
        setPreparedExecution(undefined);
        preparedTransferRef.current = undefined;
      }
      setError(e.message || 'Failed to send funds');
    } finally {
      isConfirmingRef.current = false;
      setIsConfirming(false);
    }
  };

  const handleDismiss = useCallback(() => {
    flowController.current?.cancel();
    router.back();
  }, [router]);

  const animateDismiss = useCallback(() => {
    flowController.current?.cancel();
    setSharedValue(
      translateY,
      withTiming(screenHeight, { duration: 250 }, () => {
        runOnJS(handleDismiss)();
      })
    );
  }, [translateY, screenHeight, handleDismiss]);

  const panGesture = Gesture.Pan()
    .onUpdate((event) => {
      if (event.translationY > 0) {
        setSharedValue(translateY, event.translationY);
      }
    })
    // onEnd registers an event handler; runOnJS invokes dismissal after the gesture, outside render.
    // eslint-disable-next-line react-hooks/refs
    .onEnd((event) => {
      if (event.translationY > DISMISS_THRESHOLD || event.velocityY > 1000) {
        runOnJS(animateDismiss)();
      } else {
        setSharedValue(translateY, withTiming(0, { duration: 200 }));
      }
    });

  const cardAnimatedStyle = useAnimatedStyle(() => ({
    transform: [{ translateY: translateY.value }],
  }));

  const overlayAnimatedStyle = useAnimatedStyle(() => ({
    opacity: 1 - translateY.value / (screenHeight * 0.75),
  }));

  const toggleClaim = () => {
    const next = !claimExpanded;
    setClaimExpanded(next);
    setSharedValue(claimAnim, withTiming(next ? 1 : 0, { duration: 250 }));
  };

  const selectClaim = (mode: 'auto' | 'manual') => {
    setClaimMode(mode);
    setClaimExpanded(false);
    setSharedValue(claimAnim, withTiming(0, { duration: 250 }));
  };

  const claimOptionsStyle = useAnimatedStyle(() => ({
    height: interpolate(claimAnim.value, [0, 1], [0, CLAIM_OPTIONS_HEIGHT]),
    opacity: interpolate(claimAnim.value, [0, 0.5, 1], [0, 0, 1]),
    overflow: 'hidden' as const,
  }));

  const formatTime = (seconds: number) => {
    if (seconds >= 3600) return `~${Math.round(seconds / 3600)}h`;
    if (seconds >= 60) return `~${Math.round(seconds / 60)}m`;
    return `${seconds}s`;
  };

  const formatExpiry = (seconds: number) => {
    const m = Math.floor(seconds / 60);
    const s = seconds % 60;
    return `${m}:${s.toString().padStart(2, '0')}`;
  };

  const sendAmount = quote?.sendAmount ?? '';
  const receiveAmount = quote?.receiveAmount ?? '';
  const sendFiat = sendRate && sendAmount ? `$${new BigNumber(sendAmount).multipliedBy(sendRate).toFixed(2)}` : '';
  const receiveFiat = receiveRate && receiveAmount ? `$${new BigNumber(receiveAmount).multipliedBy(receiveRate).toFixed(2)}` : '';

  const isExpired = !isNativeDeposit && !savedDeposit && !needsReview && expirySeconds <= 0;
  const isReady = !isPreparing && (!error || needsReview || savedDeposit) && !isExpired;

  if (!sendAsset || !receiveAsset || !quote) {
    router.back();
    return null;
  }

  const sendAssetInfo = getAssetInfo(sendAsset);
  const receiveAssetInfo = getAssetInfo(receiveAsset);
  const feeDisplay = sendQuote
    ? `${new BigNumber(sendQuote.fee).dividedBy(new BigNumber(10).pow(AllNetworkInfos[sendAssetInfo.network].decimals)).toFixed()} ${sendQuote.feeTicker}`
    : quote.feeTicker
      ? `${quote.fee} ${quote.feeTicker}`
      : quote.fee;

  return (
    <GestureHandlerRootView style={styles.gestureRoot}>
      <Animated.View style={[styles.overlay, overlayAnimatedStyle]}>
        <RNPressable style={styles.overlayTouchable} onPress={handleDismiss} testID="ConfirmOverlay" />
      </Animated.View>
      <View style={styles.cardWrapper} pointerEvents="box-none">
        <View style={styles.cardSpacer} pointerEvents="none" />
        <GestureDetector gesture={panGesture}>
          <Animated.View style={[styles.card, cardAnimatedStyle]}>
            <View style={styles.grabber} />

            {isPreparing ? (
              <View style={[styles.preparingContainer, { paddingBottom: 60 + insets.bottom }]}>
                <ActivityIndicator size="large" color="rgba(255, 255, 255, 0.8)" />
                <ThemedText style={styles.preparingText}>Preparing transfer...</ThemedText>
              </View>
            ) : (
              <>
                <ScrollView style={styles.scrollView} contentContainerStyle={styles.scrollContent} showsVerticalScrollIndicator={false} bounces={false}>
                  <View style={styles.container}>
                    {/* Send Amount Block */}
                    <View style={[styles.amountBlock, styles.sendBlock]} testID="ConfirmSendBlock">
                      <View style={styles.amountTextContainer}>
                        <ThemedText style={styles.amountValue}>
                          {sendAmount} {sendAssetInfo.ticker}
                        </ThemedText>
                        <ThemedText style={styles.amountFiat}>{sendFiat || '$0.00'}</ThemedText>
                      </View>
                      <TransferAssetIcon asset={sendAsset} size={44} />
                    </View>

                    {/* Arrow Divider */}
                    <View style={styles.arrowContainer}>
                      <View style={styles.arrowCircle}>
                        <Ionicons name="arrow-down" size={18} color="rgba(255, 255, 255, 0.6)" />
                      </View>
                    </View>

                    {/* Receive Amount Block */}
                    <View style={[styles.amountBlock, styles.receiveBlock]} testID="ConfirmReceiveBlock">
                      <View style={styles.amountTextContainer}>
                        <ThemedText style={styles.amountValue}>
                          {receiveAmount} {receiveAssetInfo.ticker}
                        </ThemedText>
                        <ThemedText style={styles.amountFiat}>{receiveFiat || '$0.00'}</ThemedText>
                      </View>
                      <TransferAssetIcon asset={receiveAsset} size={44} />
                    </View>

                    {/* Details */}
                    <View style={styles.detailsContainer}>
                      <View style={[styles.detailRow, styles.detailRowFirst]} testID="ConfirmRate">
                        <ThemedText style={styles.detailLabel}>Rate</ThemedText>
                        <View style={styles.detailValueRow}>
                          <ThemedText style={styles.detailValue}>{quote.rate}</ThemedText>
                          <Ionicons name="chevron-forward" size={10} color="rgba(255, 255, 255, 0.4)" />
                        </View>
                      </View>

                      <View style={styles.detailRow} testID="ConfirmFee">
                        <ThemedText style={styles.detailLabel}>Fees</ThemedText>
                        <View style={styles.detailValueRow}>
                          <ThemedText style={styles.detailValue}>{feeDisplay}</ThemedText>
                          <Ionicons name="chevron-forward" size={10} color="rgba(255, 255, 255, 0.4)" />
                        </View>
                      </View>

                      <View style={styles.detailRow} testID="ConfirmEstTime">
                        <ThemedText style={styles.detailLabel}>Est. time</ThemedText>
                        <ThemedText style={styles.detailValue}>{formatTime(quote.estimatedTime)}</ThemedText>
                      </View>
                      {hasRecoverableFunding ? (
                        <View style={styles.detailRow} testID="ConfirmProviderFee">
                          <ThemedText style={styles.detailLabel}>Provider fee (included)</ThemedText>
                          <ThemedText style={styles.detailValue}>
                            {quote.fee} {quote.feeTicker}
                          </ThemedText>
                        </View>
                      ) : null}
                      {quote.minimumReceiveAmount ? (
                        <View style={styles.detailRow} testID="ConfirmMinimumReceive">
                          <ThemedText style={styles.detailLabel}>Minimum receive</ThemedText>
                          <ThemedText style={styles.detailValue}>
                            {quote.minimumReceiveAmount} {receiveAssetInfo.ticker}
                          </ThemedText>
                        </View>
                      ) : null}

                      {!isNativeDeposit && (
                        <View style={styles.detailRow} testID="ConfirmExpiry">
                          <ThemedText style={styles.detailLabel}>Quote expires</ThemedText>
                          <ThemedText style={[styles.detailValue, expirySeconds <= 30 && styles.expiryWarning]}>{expirySeconds > 0 ? formatExpiry(expirySeconds) : 'expired'}</ThemedText>
                        </View>
                      )}

                      {quote.serviceName && (
                        <View style={styles.detailRow} testID="ConfirmProvider">
                          <ThemedText style={styles.detailLabel}>Provider</ThemedText>
                          <ThemedText style={styles.detailValue}>{quote.serviceName}</ThemedText>
                        </View>
                      )}

                      {isSparkDeposit && (
                        <View style={styles.claimContainer}>
                          <RNPressable style={[styles.detailRow, claimExpanded && styles.claimOptionRow, !claimExpanded && styles.detailRowLast]} onPress={toggleClaim} testID="ConfirmClaim">
                            <ThemedText style={styles.detailLabel}>Claim</ThemedText>
                            <View style={styles.detailValueRow}>
                              <ThemedText style={styles.detailValue}>{claimMode}</ThemedText>
                              <Ionicons name={claimExpanded ? 'chevron-down' : 'chevron-forward'} size={10} color="rgba(255, 255, 255, 0.4)" />
                            </View>
                          </RNPressable>
                          <Animated.View style={claimOptionsStyle}>
                            <RNPressable style={[styles.detailRow, styles.claimOptionRow]} onPress={() => selectClaim('auto')} testID="ConfirmClaimAuto">
                              <ThemedText style={styles.claimOptionText}>auto</ThemedText>
                              {claimMode === 'auto' && <Ionicons name="checkmark" size={16} color="rgba(255, 255, 255, 0.9)" />}
                            </RNPressable>
                            <RNPressable style={[styles.detailRow, styles.claimOptionRow, styles.detailRowLast]} onPress={() => selectClaim('manual')} testID="ConfirmClaimManual">
                              <ThemedText style={styles.claimOptionText}>manual</ThemedText>
                              {claimMode === 'manual' && <Ionicons name="checkmark" size={16} color="rgba(255, 255, 255, 0.9)" />}
                            </RNPressable>
                          </Animated.View>
                        </View>
                      )}
                    </View>

                    {/* Error */}
                    {error ? (
                      <View style={styles.errorContainer} testID="ConfirmError">
                        <ThemedText style={styles.errorText}>{error}</ThemedText>
                      </View>
                    ) : null}
                  </View>
                </ScrollView>

                {/* Confirm Button */}
                <View style={[styles.buttonContainer, { paddingBottom: 40 + insets.bottom }]}>
                  {isConfirming ? (
                    <View style={styles.loadingContainer} testID="ConfirmLoading">
                      <ActivityIndicator size="large" color="rgba(255, 255, 255, 0.8)" />
                    </View>
                  ) : (
                    <Button
                      testID="TransferConfirmButton"
                      title={needsReview ? 'Review updated quote' : savedDeposit ? 'Retry saved deposit' : 'Confirm'}
                      onPress={handleConfirm}
                      disabled={!isReady}
                      style={styles.confirmButton}
                    />
                  )}
                </View>
              </>
            )}
          </Animated.View>
        </GestureDetector>
      </View>
    </GestureHandlerRootView>
  );
}

const styles = StyleSheet.create({
  gestureRoot: {
    flex: 1,
  },
  overlay: {
    ...StyleSheet.absoluteFill,
    backgroundColor: 'rgba(0, 0, 0, 0.7)',
  },
  overlayTouchable: {
    flex: 1,
  },
  cardWrapper: {
    ...StyleSheet.absoluteFill,
    justifyContent: 'flex-end',
  },
  cardSpacer: {
    flex: 1,
  },
  card: {
    backgroundColor: 'rgba(50, 50, 50, 0.95)',
    borderTopLeftRadius: 40,
    borderTopRightRadius: 40,
    maxHeight: '85%',
    overflow: 'hidden',
  },
  grabber: {
    width: 46,
    height: 5,
    borderRadius: 40,
    backgroundColor: 'rgba(255, 255, 255, 0.2)',
    alignSelf: 'center',
    marginTop: 12,
    marginBottom: 16,
  },
  preparingContainer: {
    alignItems: 'center',
    justifyContent: 'center',
    paddingVertical: 60,
    gap: 16,
  },
  preparingText: {
    fontSize: 16,
    color: 'rgba(255, 255, 255, 0.5)',
  },
  scrollView: {
    flexShrink: 1,
  },
  scrollContent: {
    paddingBottom: 8,
  },
  container: {
    marginHorizontal: 20,
  },
  amountBlock: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingVertical: 16,
    paddingHorizontal: 16,
  },
  sendBlock: {
    backgroundColor: 'rgba(255, 255, 255, 0.1)',
    borderTopLeftRadius: 20,
    borderTopRightRadius: 20,
  },
  receiveBlock: {
    backgroundColor: 'rgba(255, 255, 255, 0.1)',
    borderBottomLeftRadius: 20,
    borderBottomRightRadius: 20,
  },
  amountTextContainer: {
    flex: 1,
  },
  amountValue: {
    fontSize: 22,
    fontWeight: '600',
    color: 'rgba(255, 255, 255, 0.9)',
  },
  amountFiat: {
    fontSize: 14,
    fontWeight: '400',
    color: 'rgba(255, 255, 255, 0.4)',
    marginTop: 4,
  },
  arrowContainer: {
    alignItems: 'center',
    marginVertical: 1,
  },
  arrowCircle: {
    width: 32,
    height: 32,
    borderRadius: 16,
    backgroundColor: 'rgba(50, 50, 50, 0.95)',
    alignItems: 'center',
    justifyContent: 'center',
    marginTop: -16,
    marginBottom: -16,
    zIndex: 1,
  },
  detailsContainer: {
    borderRadius: 16,
    marginTop: 24,
    gap: 2,
  },
  detailRow: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    paddingHorizontal: 15,
    height: 40,
    backgroundColor: 'rgba(255, 255, 255, 0.05)',
  },
  detailRowFirst: {
    borderTopLeftRadius: 16,
    borderTopRightRadius: 16,
  },
  detailRowLast: {
    borderBottomLeftRadius: 16,
    borderBottomRightRadius: 16,
  },
  claimContainer: {
    gap: 0,
  },
  claimOptionRow: {
    backgroundColor: 'rgba(255, 255, 255, 0.1)',
  },
  detailLabel: {
    fontSize: 13,
    fontWeight: '500',
    fontFamily: 'Inter',
    color: 'rgba(255, 255, 255, 1)',
    letterSpacing: -0.26,
  },
  detailValueRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
  },
  detailValue: {
    fontSize: 13,
    fontWeight: '500',
    fontFamily: 'Inter',
    color: 'rgba(255, 255, 255, 0.6)',
    letterSpacing: -0.26,
  },
  claimOptionText: {
    fontSize: 13,
    fontWeight: '500',
    fontFamily: 'Inter',
    color: 'rgba(255, 255, 255, 0.7)',
    letterSpacing: -0.26,
  },
  expiryWarning: {
    color: '#FF9500',
  },
  errorContainer: {
    backgroundColor: 'rgba(255, 59, 48, 0.1)',
    borderRadius: 12,
    padding: 12,
    marginTop: 16,
  },
  errorText: {
    color: '#FF3B30',
    fontSize: 14,
    textAlign: 'center',
  },
  buttonContainer: {
    paddingHorizontal: 20,
    paddingTop: 16,
  },
  confirmButton: {
    height: 56,
    backgroundColor: 'rgba(255, 255, 255, 0.3)',
  },
  loadingContainer: {
    alignItems: 'center',
    padding: 20,
  },
});
