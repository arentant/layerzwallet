import { Ionicons } from '@expo/vector-icons';
import BigNumber from 'bignumber.js';
import * as Clipboard from 'expo-clipboard';
import * as Haptics from 'expo-haptics';
import { Stack, useLocalSearchParams, useRouter, useFocusEffect } from 'expo-router';
import React, { useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react';
import { ActivityIndicator, Animated, BackHandler, ScrollView, Share, StyleSheet, useWindowDimensions, Linking, View } from 'react-native';
import Pressable from '../components/Pressable';
import QRCode from 'react-native-qrcode-svg';

import RadialGradientScreen from '@/components/RadialGradientScreen';
import ScreenHeader from '@/components/navigation/ScreenHeader';
import { ThemedText } from '@/components/ThemedText';
import { BackgroundExecutor } from '@/src/modules/background-executor';
import { AccountNumberContext } from '@shared/hooks/AccountNumberContext';
import { NetworkContext } from '@shared/hooks/NetworkContext';
import { useBalance } from '@shared/hooks/useBalance';
import { getDecimalsByNetwork, getTickerByNetwork } from '@shared/models/network-getters';
import { capitalizeFirstLetter, formatBalance } from '@shared/modules/string-utils';
import { StringNumber } from '@shared/types/string-number';
import { NETWORK_SPARK, NETWORK_STACKS, NETWORK_LIGHTNING, NETWORK_USDT, NETWORK_ROOTSTOCK, NETWORK_LIQUID, Networks } from '@shared/types/networks';
import { walletCanHaveTokens } from '@shared/class/wallets/interface-can-have-tokens';
import { overlayBackground } from '@shared/constants/Colors';
import Button from '@/components/Button';
import { getAssetInfo, toAssetId } from '@shared/models/asset-info';
import { AssetId } from '@shared/types/asset';
import { useTransferService } from '@shared/hooks/useTransferService';
import { useLayerswapDeposit } from '@shared/hooks/useLayerswapDeposit';
import { isActiveStatus, getStatusLabel } from '@shared/types/transfer';
import { LayerzStorage } from '@/src/class/layerz-storage';
import { Image } from 'expo-image';
import SectionContainer from '@/components/SectionContainer';
import SettingsRow from '@/components/SettingsRow';
import TransferAssetIcon from '@/components/transfer/TransferAssetIcon';
import AssetPicker from '@/components/transfer/AssetPicker';
import { depositSummaryRows, depositTierRows } from '@shared/models/deposit-details';

export type ReceiveTokenProps = {
  network: Networks;
  asset?: AssetId;
  direct?: string;
};

export default function ReceiveScreen() {
  const { network: networkFromContext } = useContext(NetworkContext);
  const params = useLocalSearchParams<ReceiveTokenProps>();
  const explicitAsset = toAssetId(params.asset);
  const network = explicitAsset ? getAssetInfo(explicitAsset).network : ((params.network ?? networkFromContext) as Networks);
  const { accountNumber } = useContext(AccountNumberContext);
  const asset = explicitAsset || toAssetId(`native:${network}`);
  // Reset all visible state atomically when the receiving destination or pocket changes.
  return <ReceiveFlow key={`${network}:${asset}:${accountNumber}:${params.direct}`} network={network} asset={asset} accountNumber={accountNumber} direct={params.direct === '1'} />;
}

function ReceiveFlow({ network, asset, accountNumber, direct }: { network: Networks; asset?: AssetId; accountNumber: number; direct: boolean }) {
  const router = useRouter();
  const { width } = useWindowDimensions();
  const flow = useLayerswapDeposit(useTransferService(LayerzStorage), BackgroundExecutor, asset, accountNumber);
  const { setStage: setReceiveStage, stage: receiveStage, back: receiveBack } = flow;
  useEffect(() => {
    if (direct) setReceiveStage('direct');
  }, [direct, setReceiveStage]);
  useEffect(() => {
    if (receiveStage === 'direct' && network === NETWORK_LIGHTNING) router.replace('/ReceiveOnLightningAddress');
  }, [receiveStage, network, router]);
  useFocusEffect(
    useCallback(() => {
      const subscription = BackHandler.addEventListener('hardwareBackPress', () => {
        if (receiveStage === 'method' || (receiveStage === 'direct' && (flow.sameNetworkOnly || direct))) return false;
        receiveBack();
        return true;
      });
      return () => subscription.remove();
    }, [receiveStage, receiveBack, flow.sameNetworkOnly, direct])
  );
  const [address, setAddress] = useState('');
  const [isLoading, setIsLoading] = useState(true);
  const [oldBalance, setOldBalance] = useState<StringNumber>('');
  const [isCopied, setIsCopied] = useState(false);
  const [isSharing, setIsSharing] = useState(false);
  const scaleAnim = useMemo(() => new Animated.Value(1), []);
  const opacityAnim = useMemo(() => new Animated.Value(1), []);
  const pressScaleAnim = useMemo(() => new Animated.Value(1), []);
  const { balance } = useBalance(network, accountNumber, BackgroundExecutor);
  const [stacksTokenReceiveInfo, setStacksTokenReceiveInfo] = useState<{
    symbol: string;
    name: string;
    decimals: number;
    amountDelta: StringNumber;
  } | null>(null);
  const tokenInitialRef = React.useRef<Map<string, string> | null>(null);
  const tokenPollRef = React.useRef<NodeJS.Timeout | number | null>(null);

  /**
   * returns false if new balance is NOT greater than old one, otherwise it returns the precise difference between
   * balances
   */
  const isNewBalanceGT = useCallback((): false | StringNumber => {
    if (Boolean(balance && oldBalance && new BigNumber(balance).gt(oldBalance))) {
      return new BigNumber(balance ?? '0').minus(oldBalance).toString(10);
    }

    return false;
  }, [balance, oldBalance]);

  useEffect(() => {
    if (!oldBalance && balance) {
      const timeout = setTimeout(() => {
        setOldBalance(balance);
      }, 0);
      return () => clearTimeout(timeout);
    }
  }, [balance, oldBalance]);

  // tokens polling: cache initial holdings and detect increases
  useEffect(() => {
    if (network !== NETWORK_STACKS && network !== NETWORK_SPARK) {
      return;
    }

    let cancelled = false;

    const start = async () => {
      const wallet = await BackgroundExecutor.lazyInitWallet(network, accountNumber);
      if (cancelled) return;
      if (!walletCanHaveTokens(wallet)) return;

      await wallet.fetchTokenBalances();
      const initialMap = new Map<string, string>();
      for (const token of wallet.getTokenBalances()) {
        initialMap.set(token.id, String(token.balance ?? '0'));
      }
      tokenInitialRef.current = initialMap;

      const poll = async () => {
        const w = await BackgroundExecutor.lazyInitWallet(network, accountNumber);
        if (!walletCanHaveTokens(w)) return;
        await w.fetchTokenBalances();
        const currentTokens = w.getTokenBalances();
        for (const token of currentTokens) {
          const key = token.id;
          const current = new BigNumber(String(token.balance ?? '0'));
          const initial = new BigNumber(tokenInitialRef.current?.get(key) ?? '0');
          if (current.gt(initial)) {
            const delta = current.minus(initial).toString(10);
            setStacksTokenReceiveInfo({
              symbol: token.symbol,
              name: token.name,
              decimals: token.decimals,
              amountDelta: delta,
            });
            if (tokenPollRef.current) {
              clearInterval(tokenPollRef.current as number);
            }
            return;
          }
        }
      };

      tokenPollRef.current = setInterval(poll, 4_000);
    };

    start();

    return () => {
      cancelled = true;
      if (tokenPollRef.current) {
        clearInterval(tokenPollRef.current as number);
      }
    };
  }, [accountNumber, network]);

  useEffect(() => {
    let active = true;
    if (network !== NETWORK_LIGHTNING && network !== NETWORK_USDT) {
      void BackgroundExecutor.getAddress(network, accountNumber)
        .then((value) => {
          if (active) setAddress(value);
        })
        .catch(() => {})
        .finally(() => {
          if (active) setIsLoading(false);
        });
    }
    return () => {
      active = false;
    };
  }, [network, accountNumber]);

  const handleShare = async (paymentAddress = address, paymentNetwork: string = network) => {
    setIsSharing(true);
    try {
      await Share.share({
        message:
          paymentAddress === address
            ? `Receive ${asset ? getAssetInfo(asset).ticker : capitalizeFirstLetter(paymentNetwork)} on ${asset ? getAssetInfo(asset).networkDisplayName : capitalizeFirstLetter(paymentNetwork)} in Pocket ${accountNumber + 1}: ${paymentAddress}`
            : `Deposit ${flow.session?.source.token.symbol || ''} on ${paymentNetwork} to ${paymentAddress}. Receive ${asset ? getAssetInfo(asset).ticker : ''} in Layerz.`,
      });
    } finally {
      setIsSharing(false);
    }
  };

  const handleCopyAddress = async (paymentAddress = address) => {
    if (paymentAddress) {
      await Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Medium);

      Animated.timing(opacityAnim, {
        toValue: 0,
        duration: 150,
        useNativeDriver: true,
      }).start(() => {
        setIsCopied(true);

        Animated.timing(opacityAnim, {
          toValue: 1,
          duration: 150,
          useNativeDriver: true,
        }).start();
      });

      Animated.sequence([
        Animated.timing(scaleAnim, {
          toValue: 0.95,
          duration: 100,
          useNativeDriver: true,
        }),
        Animated.timing(scaleAnim, {
          toValue: 1,
          duration: 100,
          useNativeDriver: true,
        }),
      ]).start();

      await Clipboard.setStringAsync(paymentAddress);
      setTimeout(() => {
        Animated.timing(opacityAnim, {
          toValue: 0,
          duration: 150,
          useNativeDriver: true,
        }).start(() => {
          setIsCopied(false);

          Animated.timing(opacityAnim, {
            toValue: 1,
            duration: 150,
            useNativeDriver: true,
          }).start();
        });
      }, 2000);
    }
  };

  const handlePressIn = () => {
    Animated.timing(pressScaleAnim, {
      toValue: 0.98,
      duration: 100,
      useNativeDriver: true,
    }).start();
  };

  const handlePressOut = () => {
    Animated.timing(pressScaleAnim, {
      toValue: 1,
      duration: 100,
      useNativeDriver: true,
    }).start();
  };

  const formatAddressWithOpacity = (addr: string) => {
    if (!addr) return null;
    const groups = addr.match(/.{1,4}/g) || [];

    return (
      <>
        {groups.map((group, index) => {
          const isFirstOrLast = index === 0 || index === groups.length - 1;
          const opacity = isFirstOrLast ? 1 : 0.6;

          return (
            <ThemedText key={index} style={[styles.addressDisplay, { opacity }]}>
              {group}
              {index < groups.length - 1 && '  '}
            </ThemedText>
          );
        })}
      </>
    );
  };

  const receiveQr = (value: string, compact = false) => (
    <QRCode
      testID="AddressQrCode"
      value={value}
      size={Math.min(compact ? 224 : 280, width - (compact ? 128 : 96))}
      backgroundColor="#ffffff"
      color="black"
      logo={require('@/assets/images/logo-qr.png')}
      logoSize={Math.min(compact ? 48 : 60, (width - 128) / 5)}
      logoMargin={6}
      logoBackgroundColor="#000000"
      logoBorderRadius={12}
    />
  );
  const destinationSummary = (
    <View style={styles.depositDestination}>
      {asset ? <TransferAssetIcon asset={asset} size={44} /> : null}
      <View style={{ flex: 1, gap: 3 }}>
        <ThemedText style={styles.depositCaption}>Receiving</ThemedText>
        <ThemedText style={styles.depositDestinationTitle}>{asset ? `${getAssetInfo(asset).ticker} on ${getAssetInfo(asset).networkDisplayName}` : 'Into your wallet'}</ThemedText>
      </View>
      <View style={styles.depositPocket}>
        <ThemedText style={styles.depositCaption}>Pocket {accountNumber + 1}</ThemedText>
      </View>
    </View>
  );
  const backFromDirect = () => (flow.sameNetworkOnly || direct ? router.back() : flow.setStage('method'));
  if (flow.stage === 'direct' && network === NETWORK_LIGHTNING) return null;
  if (flow.stage !== 'direct') {
    const title = flow.stage === 'method' ? 'Receive' : flow.stage === 'chain' ? 'Select network' : flow.stage === 'token' ? 'Select token' : 'Deposit instructions';
    const back = () => (flow.stage === 'method' ? router.back() : flow.back());
    return (
      <RadialGradientScreen network={network}>
        <Stack.Screen options={{ headerShown: false }} />
        <ScreenHeader
          title={title}
          onBackPress={back}
          rightComponent={
            <Pressable onPress={() => router.back()} testID="ReceiveClose" accessibilityLabel="Close Receive">
              <Ionicons name="close" size={24} color="white" />
            </Pressable>
          }
        />
        {destinationSummary}
        {flow.stage === 'chain' || flow.stage === 'token' ? (
          <View style={{ flex: 1, paddingHorizontal: 16 }}>
            {flow.error ? (
              <View style={styles.depositPickerNotice}>
                <View style={styles.depositNoticeCopy}>
                  <Ionicons name="alert-circle-outline" size={20} color="rgba(255,255,255,0.7)" />
                  <ThemedText accessibilityRole="alert" style={styles.depositNoticeText}>
                    {flow.error}
                  </ThemedText>
                </View>
                <Button title="Retry" variant="secondary" onPress={flow.retry} style={{ alignSelf: 'flex-start' }} />
              </View>
            ) : null}
            <AssetPicker
              disabled={flow.busy}
              key={flow.stage + flow.chain}
              items={
                flow.stage === 'chain'
                  ? [...new Map(flow.sources.map((item) => [item.network.name, item.network])).values()].map((item) => ({
                      id: item.name,
                      name: item.display_name,
                      networkDisplayName: 'Network',
                      logo: item.logo,
                      searchText: item.name,
                    }))
                  : flow.sources
                      .filter((item) => item.network.name === flow.chain)
                      .map((item) => ({
                        id: `${item.network.name}:${item.token.contract || item.token.asset || item.token.symbol}`,
                        name: item.token.display_asset || item.token.symbol,
                        networkDisplayName: item.network.display_name,
                        logo: item.token.logo,
                        searchText: item.token.symbol,
                      }))
              }
              onSelect={(id) => {
                if (flow.stage === 'chain') flow.selectChain(id);
                else {
                  const source = flow.sources.find((item) => `${item.network.name}:${item.token.contract || item.token.asset || item.token.symbol}` === id);
                  if (source) flow.selectToken(source);
                }
              }}
            />
          </View>
        ) : (
          <ScrollView contentContainerStyle={styles.scrollContent} keyboardShouldPersistTaps="handled">
            <IncomingDepositForm
              flow={flow}
              asset={asset}
              onClose={() => router.back()}
              onDirect={() => {
                if (network === NETWORK_LIGHTNING) router.push('/ReceiveOnLightningAddress');
                else flow.setStage('direct');
              }}
              renderInstructions={(depositAddress) => (
                <View style={styles.depositPayment}>
                  <ThemedText style={styles.depositCaption}>Deposit address · {flow.session?.source.network.display_name}</ThemedText>
                  <View style={styles.depositQrFrame}>{receiveQr(depositAddress, true)}</View>
                  <ThemedText selectable style={styles.depositAddress}>
                    {depositAddress}
                  </ThemedText>
                  <View style={styles.depositActions}>
                    <Button title={isCopied ? 'Copied ✓' : 'Copy address'} variant="secondary" style={{ flex: 1 }} testID="DepositCopyButton" onPress={() => void handleCopyAddress(depositAddress)} />
                    <Button
                      title="Share"
                      accessibilityLabel="Share deposit address"
                      variant="secondary"
                      style={{ flex: 1 }}
                      testID="DepositShareButton"
                      onPress={() => void handleShare(depositAddress, flow.session?.source.network.display_name)}
                    />
                  </View>
                </View>
              )}
            />
          </ScrollView>
        )}
      </RadialGradientScreen>
    );
  }
  if (network === NETWORK_USDT) {
    return (
      <RadialGradientScreen network={network}>
        <Stack.Screen options={{ headerShown: false }} />
        <ScreenHeader title="Layer to receive" onBackPress={backFromDirect} />
        <View style={{ padding: 16, gap: 12 }}>
          {[NETWORK_ROOTSTOCK, NETWORK_LIQUID, NETWORK_SPARK].map((target) => (
            <Button
              key={target}
              title={`Receive via ${capitalizeFirstLetter(target)}`}
              onPress={() =>
                router.push({
                  pathname: '/Receive',
                  params: { network: target, direct: '1', asset: target === NETWORK_LIQUID ? 'token:liquid:usdt' : target === NETWORK_SPARK ? 'token:spark:usdb' : 'token:rootstock:usdt' },
                })
              }
            />
          ))}
        </View>
      </RadialGradientScreen>
    );
  }
  if ((network === NETWORK_STACKS || network === NETWORK_SPARK) && stacksTokenReceiveInfo) {
    return (
      <RadialGradientScreen network={network}>
        <Stack.Screen options={{ headerShown: false }} />

        <ScreenHeader title={`Receive on ${capitalizeFirstLetter(network)}`} onBackPress={backFromDirect} />
        {destinationSummary}

        <ScrollView contentContainerStyle={styles.scrollContent}>
          <View style={styles.contentContainer}>
            <View style={styles.tokenSuccessContainer}>
              <Ionicons name="checkmark-circle" size={64} color="#4CAF50" style={styles.tokenSuccessIcon} />
              <ThemedText style={styles.tokenSuccessTitle}>
                Received: +{formatBalance(String(stacksTokenReceiveInfo.amountDelta), stacksTokenReceiveInfo.decimals, 8)} {stacksTokenReceiveInfo.symbol}
              </ThemedText>
              <ThemedText style={styles.tokenSuccessSubtitle}>{stacksTokenReceiveInfo.name}</ThemedText>
            </View>
          </View>
        </ScrollView>
      </RadialGradientScreen>
    );
  }

  if (isNewBalanceGT()) {
    return (
      <RadialGradientScreen network={network}>
        <Stack.Screen options={{ headerShown: false }} />

        <ScreenHeader title={`Receive on ${capitalizeFirstLetter(network)}`} onBackPress={backFromDirect} />
        {destinationSummary}

        <ScrollView contentContainerStyle={styles.scrollContent}>
          <View style={styles.contentContainer}>
            <ThemedText testID="NetworkAddressHeader" style={styles.successMessage}>
              Received: +{isNewBalanceGT() ? formatBalance(String(isNewBalanceGT()), getDecimalsByNetwork(network), 8) : ''} {getTickerByNetwork(network)}
            </ThemedText>
          </View>
        </ScrollView>
      </RadialGradientScreen>
    );
  }

  return (
    <RadialGradientScreen network={network}>
      <Stack.Screen options={{ headerShown: false }} />

      <ScreenHeader title={`Receive on ${capitalizeFirstLetter(network)}`} onBackPress={backFromDirect} />
      {destinationSummary}

      <ScrollView contentContainerStyle={styles.scrollContent}>
        <View style={styles.contentContainer}>
          <View style={styles.qrSection}>
            {!isLoading && address ? (
              <Pressable onPress={() => void handleCopyAddress()} onPressIn={handlePressIn} onPressOut={handlePressOut} testID="CopyAddressButton" disabled={!address || isCopied || isSharing}>
                <Animated.View style={[styles.qrAndAddressContainer, { transform: [{ scale: pressScaleAnim }] }]}>
                  <View style={styles.qrContainer} testID="QrContainer">
                    {receiveQr(address)}
                  </View>

                  <View style={styles.addressContainer}>
                    {isCopied ? (
                      <Animated.View
                        style={{
                          transform: [{ scale: scaleAnim }],
                          opacity: opacityAnim,
                        }}
                      >
                        <ThemedText style={styles.addressDisplay} testID="AddressText">
                          Copied ✓
                        </ThemedText>
                      </Animated.View>
                    ) : (
                      <Animated.View
                        style={[
                          styles.addressTextContainer,
                          {
                            transform: [{ scale: scaleAnim }],
                            opacity: opacityAnim,
                          },
                        ]}
                        testID="AddressText"
                      >
                        {formatAddressWithOpacity(address)}
                      </Animated.View>
                    )}
                  </View>
                </Animated.View>
              </Pressable>
            ) : (
              <>
                <View style={styles.qrContainer} testID="QrContainer">
                  {isLoading ? (
                    <View style={styles.qrPlaceholder} testID="LoadingPlaceholder">
                      <ActivityIndicator size="large" color="#ffffff" />
                      <ThemedText style={styles.loadingText}>Loading address...</ThemedText>
                    </View>
                  ) : (
                    <View style={styles.qrPlaceholder}>
                      <ThemedText style={styles.errorText}>No address available</ThemedText>
                    </View>
                  )}
                </View>
              </>
            )}
          </View>

          <View style={styles.actionButtons}>
            <Pressable testID="ShareButton" onPress={() => void handleShare()} style={styles.shareButton} disabled={!address}>
              <ThemedText style={styles.shareButtonText}>Share...</ThemedText>
            </Pressable>
          </View>
        </View>
      </ScrollView>
    </RadialGradientScreen>
  );
}

function IncomingDepositForm({
  flow,
  asset,
  renderInstructions,
  onDirect,
  onClose,
}: {
  flow: ReturnType<typeof useLayerswapDeposit>;
  asset?: AssetId;
  renderInstructions: (address: string) => React.ReactNode;
  onDirect: () => void;
  onClose: () => void;
}) {
  const [expanded, setExpanded] = useState(false);
  const [showDestination, setShowDestination] = useState(false);
  const [showTransactions, setShowTransactions] = useState(false);
  const session = flow.session;
  const info = asset ? getAssetInfo(asset) : undefined;
  const deposits = flow.sessions.filter((item) => item.destinationAsset === asset && item.status !== 'expired');
  const depositGroups = [
    { title: 'Pending deposits', items: deposits.filter((item) => isActiveStatus(item.status)) },
    { title: 'Recent deposits', items: deposits.filter((item) => !isActiveStatus(item.status)) },
  ];
  const summaryRows = session?.tiers ? depositSummaryRows(session.tiers, session.source.token.symbol) : [];
  return (
    <View style={styles.depositForm}>
      {flow.stage === 'method' ? (
        <>
          <ThemedText style={styles.depositSectionTitle}>Choose a funding method</ThemedText>
          <SectionContainer style={styles.depositSection} contentStyle={{ paddingVertical: 0 }}>
            <SettingsRow
              descriptionStyle={[styles.depositCaption, { opacity: 1 }]}
              title="From another network"
              style={{ opacity: 1 }}
              description={flow.unavailableReason || 'Bridge from a wallet or exchange'}
              icon={
                <View style={styles.depositMethodIcon}>
                  <Ionicons name="globe-outline" size={24} color="white" />
                </View>
              }
              disabled={!!flow.unavailableReason}
              showBottomDivider
              testID="LayerswapReceiveButton"
              onPress={() => flow.setStage('chain')}
            />
            <SettingsRow
              descriptionStyle={[styles.depositCaption, { opacity: 1 }]}
              title="From the same network"
              description={
                info?.network === NETWORK_LIGHTNING ? 'Use a Lightning address or invoice' : info?.network === NETWORK_USDT ? 'Choose the receiving layer' : 'Use your existing receiving address'
              }
              icon={
                <View style={styles.depositMethodIcon}>
                  <Ionicons name="qr-code-outline" size={24} color="white" />
                </View>
              }
              testID="DirectReceiveButton"
              onPress={onDirect}
            />
          </SectionContainer>
        </>
      ) : null}
      {flow.error ? (
        <View style={styles.depositNotice}>
          <Ionicons name="alert-circle-outline" size={20} color="rgba(255,255,255,0.7)" />
          <ThemedText accessibilityRole="alert" style={styles.depositNoticeText}>
            {flow.error}
          </ThemedText>
          <Button title="Retry" variant="secondary" onPress={flow.retry} />
        </View>
      ) : null}
      {flow.busy && !session ? (
        <View style={styles.depositLoading}>
          <ActivityIndicator color="white" accessibilityLabel="Loading deposit" />
          <ThemedText style={styles.depositSectionTitle}>Preparing your deposit</ThemedText>
          <ThemedText style={styles.depositCaption}>Getting a secure address from Layerswap…</ThemedText>
        </View>
      ) : null}
      {flow.quote && !session ? (
        <SectionContainer title="Review updated deposit" style={styles.depositSection}>
          {[
            { label: 'Estimated receive', value: `${flow.quote.quote.receive_amount} ${info?.ticker}` },
            { label: 'Minimum receive', value: `${flow.quote.quote.min_receive_amount} ${info?.ticker}` },
            { label: 'Provider fee (included)', value: `${flow.quote.quote.total_fee} ${flow.quote.source.token.symbol}` },
          ].map((row) => (
            <View key={row.label} style={styles.depositDetailRow}>
              <ThemedText style={styles.depositDetailLabel}>{row.label}</ThemedText>
              <ThemedText style={styles.depositDetailValue}>{row.value}</ThemedText>
            </View>
          ))}
          <View style={{ padding: 16, gap: 12 }}>
            <Button title="Get deposit instructions" disabled={flow.busy} onPress={() => void flow.create()} />
          </View>
        </SectionContainer>
      ) : null}
      {session && flow.stage === 'instructions' ? (
        <View style={{ gap: 20 }} testID="LayerswapDepositInstructions">
          <View style={styles.depositRoute}>
            <View style={styles.depositMethodIcon}>
              {session.source.token.logo ? (
                <Image source={{ uri: session.source.token.logo }} style={{ width: 30, height: 30 }} contentFit="contain" />
              ) : (
                <Ionicons name="arrow-down-outline" size={22} color="white" />
              )}
            </View>
            <View style={{ flex: 1, gap: 3 }}>
              <ThemedText style={styles.depositRouteTitle}>
                {session.historyOnly ? 'Deposit ' : 'Send '}
                {session.amountMode === 'variable' ? '' : `exactly ${session.amount} `}
                {session.source.token.symbol}
              </ThemedText>
              <ThemedText style={styles.depositCaption}>{session.source.network.display_name} network</ThemedText>
            </View>
          </View>
          <View style={styles.depositStatus}>
            <Ionicons name={session.status === 'completed' ? 'checkmark-circle-outline' : 'time-outline'} size={16} color="rgba(255,255,255,0.75)" />
            <ThemedText style={styles.depositStatusText}>{getStatusLabel(session.status)}</ThemedText>
          </View>
          <SectionContainer style={styles.depositSection} contentStyle={{ paddingVertical: 0 }}>
            {session.status === 'waiting' && !session.needsReview && !session.historyOnly ? (
              renderInstructions(session.actions[0].to_address!)
            ) : (
              <View style={styles.depositProgress}>
                <Ionicons name={session.status === 'completed' ? 'checkmark-circle-outline' : session.needsReview ? 'alert-circle-outline' : 'time-outline'} size={44} color="rgba(255,255,255,0.8)" />
                <ThemedText style={styles.depositSectionTitle}>{session.settledAmount ? `Received ${session.settledAmount} ${info?.ticker}` : getStatusLabel(session.status)}</ThemedText>
                <ThemedText style={[styles.depositCaption, { textAlign: 'center' }]}>
                  {session.historyOnly
                    ? 'View this deposit on Layerswap for details and support.'
                    : session.needsReview
                      ? 'Funding instructions changed or require review. Do not send another payment. Check tracking for help.'
                      : 'Follow the transfer status before sending another payment.'}
                </ThemedText>
              </View>
            )}
          </SectionContainer>
          {summaryRows.length ? (
            <SectionContainer title="Deposit details" style={styles.depositSection}>
              {summaryRows.map((row) => (
                <View key={row.label} style={styles.depositDetailRow}>
                  <ThemedText style={styles.depositDetailLabel}>{row.label}</ThemedText>
                  <View style={styles.depositDetailValueGroup}>
                    <ThemedText style={styles.depositDetailValue}>{row.value}</ThemedText>
                    {row.hint ? <ThemedText style={styles.depositCaption}>{row.hint}</ThemedText> : null}
                  </View>
                </View>
              ))}
            </SectionContainer>
          ) : null}
          {session.amountMode !== 'variable' ? (
            <SectionContainer title="Original quote" style={styles.depositSection}>
              <View style={styles.depositDetailRow}>
                <ThemedText style={styles.depositDetailLabel}>{session.settledAmount ? 'Received' : 'Estimated receive'}</ThemedText>
                <ThemedText style={styles.depositDetailValue}>
                  {session.settledAmount ?? session.receiveAmount} {info?.ticker}
                </ThemedText>
              </View>
              <View style={styles.depositDetailRow}>
                <ThemedText style={styles.depositDetailLabel}>Minimum at review</ThemedText>
                <ThemedText style={styles.depositDetailValue}>
                  {session.reviewedMinimumReceiveAmount ?? session.minimumReceiveAmount} {info?.ticker}
                </ThemedText>
              </View>
            </SectionContainer>
          ) : null}
          {session.tiers?.length ? (
            <SectionContainer title="Fees" style={styles.depositSection} contentStyle={{ paddingVertical: 0 }}>
              <SettingsRow
                descriptionStyle={[styles.depositCaption, { opacity: 1 }]}
                title={`${session.tiers[0].total_percentage_fee}% + ${session.tiers[0].total_fixed_fee_in_source} ${session.source.token.symbol}`}
                description={`For ${session.tiers[0].min_amount}–${session.tiers[0].max_amount} ${session.source.token.symbol} · ${expanded ? 'Hide breakdown' : 'View breakdown'}`}
                onPress={() => setExpanded(!expanded)}
                testID="DepositFeeBreakdown"
              />
              {expanded
                ? session.tiers.map((tier, index) => (
                    <View key={index} style={styles.depositFeeTier}>
                      <ThemedText style={styles.depositFeeRange}>
                        For {tier.min_amount}–{tier.max_amount} {session.source.token.symbol}
                      </ThemedText>
                      {depositTierRows(tier, session.source.token.symbol).map((row) => (
                        <View key={row.label} style={styles.depositDetailRow}>
                          <ThemedText style={styles.depositDetailLabel}>{row.label}</ThemedText>
                          <View style={styles.depositDetailValueGroup}>
                            <ThemedText style={styles.depositDetailValue}>{row.value}</ThemedText>
                            {row.hint ? <ThemedText style={styles.depositCaption}>{row.hint}</ThemedText> : null}
                          </View>
                        </View>
                      ))}
                    </View>
                  ))
                : null}
              {session.amountMode === 'variable' ? (
                <SettingsRow
                  descriptionStyle={[styles.depositCaption, { opacity: 1 }]}
                  title={flow.busy ? 'Refreshing…' : 'Refresh fee estimates'}
                  disabled={flow.busy}
                  hideChevron
                  icon={<Ionicons name="refresh-outline" size={18} color="rgba(255,255,255,0.65)" />}
                  onPress={() => void flow.refreshFees()}
                />
              ) : null}
            </SectionContainer>
          ) : null}
          <View>
            <Pressable style={styles.depositExpandable} onPress={() => setShowDestination(!showDestination)}>
              <ThemedText style={styles.depositCaption}>Receiving address</ThemedText>
              <Ionicons name={showDestination ? 'chevron-down' : 'chevron-forward'} size={14} color="rgba(255,255,255,0.5)" />
            </Pressable>
            {showDestination ? (
              <ThemedText selectable style={styles.depositAddressSmall}>
                {session.destinationAddress}
              </ThemedText>
            ) : null}
          </View>
          {session.failureReason ? (
            <View style={styles.depositNotice}>
              <Ionicons name="alert-circle-outline" size={20} color="rgba(255,255,255,0.7)" />
              <ThemedText style={styles.depositNoticeText}>{session.failureReason}</ThemedText>
            </View>
          ) : null}
          {session.transactionHashes?.length ? (
            <View>
              <Pressable style={styles.depositExpandable} onPress={() => setShowTransactions(!showTransactions)}>
                <ThemedText style={styles.depositCaption}>Transactions</ThemedText>
                <Ionicons name={showTransactions ? 'chevron-down' : 'chevron-forward'} size={14} color="rgba(255,255,255,0.5)" />
              </Pressable>
              {showTransactions
                ? session.transactionHashes.map((hash) => (
                    <ThemedText selectable key={hash} style={styles.depositAddressSmall}>
                      {hash}
                    </ThemedText>
                  ))
                : null}
            </View>
          ) : null}
          <Button title="Track deposit" accessibilityLabel="Track deposit or get help from Layerswap" variant="secondary" onPress={() => void Linking.openURL('https://layerswap.io/explorer')} />
          <Button title="Done" variant="high" onPress={onClose} />
          <ThemedText style={styles.depositFootnote}>Your wallet or exchange may charge a separate network or withdrawal fee.</ThemedText>
        </View>
      ) : null}
      {flow.stage === 'method'
        ? depositGroups
            .filter((group) => group.items.length)
            .map((group) => (
              <SectionContainer key={group.title} title={group.title} style={styles.depositSection} contentStyle={{ paddingVertical: 0 }}>
                {group.items.map((item, index) => (
                  <SettingsRow
                    descriptionStyle={[styles.depositCaption, { opacity: 1 }]}
                    key={item.id}
                    title={`${item.amountMode === 'variable' ? '' : item.amount + ' '}${item.source.token.symbol}`}
                    description={`${item.source.network.display_name} · ${item.needsReview ? 'Review updated terms' : getStatusLabel(item.status)}`}
                    icon={
                      <View style={styles.depositMethodIcon}>
                        <Ionicons name="time-outline" size={22} color="rgba(255,255,255,0.7)" />
                      </View>
                    }
                    showBottomDivider={index < group.items.length - 1}
                    disabled={flow.busy}
                    onPress={() => {
                      void flow.open(item);
                    }}
                  />
                ))}
              </SectionContainer>
            ))
        : null}
    </View>
  );
}

const styles = StyleSheet.create({
  depositForm: { paddingTop: 0, paddingBottom: 32, gap: 20 },
  depositSection: { marginBottom: 0 },
  depositSectionTitle: { fontSize: 18, lineHeight: 24, fontWeight: '500', color: 'white' },
  depositDestination: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
    padding: 16,
    marginHorizontal: 16,
    marginBottom: 24,
    backgroundColor: 'rgba(255,255,255,0.08)',
    borderWidth: 1,
    borderColor: 'rgba(255,255,255,0.1)',
    borderRadius: 20,
  },
  depositDestinationTitle: { fontSize: 16, lineHeight: 22, fontWeight: '500', color: 'white' },
  depositCaption: { fontSize: 13, lineHeight: 19, color: 'rgba(255,255,255,0.55)' },
  depositPocket: { backgroundColor: 'rgba(255,255,255,0.08)', borderRadius: 8, paddingVertical: 4, paddingHorizontal: 8 },
  depositMethodIcon: { width: 44, height: 44, borderRadius: 22, backgroundColor: overlayBackground, alignItems: 'center', justifyContent: 'center' },
  depositPickerNotice: { padding: 16, gap: 16, marginBottom: 20, borderRadius: 12, backgroundColor: 'rgba(255,255,255,0.08)' },
  depositNoticeCopy: { flexDirection: 'row', alignItems: 'center', gap: 12 },
  depositNotice: { flexDirection: 'row', alignItems: 'center', gap: 10, padding: 14, borderRadius: 12, backgroundColor: 'rgba(255,255,255,0.08)' },
  depositNoticeText: { flex: 1, fontSize: 13, lineHeight: 20, color: 'rgba(255,255,255,0.75)' },
  depositLoading: { alignItems: 'center', paddingVertical: 40, gap: 14 },
  depositPayment: { alignItems: 'center', padding: 20, gap: 16 },
  depositQrFrame: { padding: 16, backgroundColor: 'white', borderRadius: 16, alignSelf: 'center' },
  depositAddress: { fontSize: 13, lineHeight: 21, color: 'rgba(255,255,255,0.85)', textAlign: 'center', paddingHorizontal: 8 },
  depositActions: { flexDirection: 'row', gap: 10, width: '100%' },
  depositRoute: { flexDirection: 'row', alignItems: 'center', gap: 12 },
  depositRouteTitle: { color: 'white', fontSize: 18, lineHeight: 24, fontWeight: '500' },
  depositStatus: {
    alignSelf: 'flex-start',
    flexDirection: 'row',
    gap: 6,
    alignItems: 'center',
    borderRadius: 20,
    backgroundColor: overlayBackground,
    paddingVertical: 6,
    paddingHorizontal: 10,
    marginTop: -8,
  },
  depositStatusText: { fontSize: 12, lineHeight: 18, color: 'rgba(255,255,255,0.75)' },
  depositDetailRow: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'flex-start', gap: 16, paddingHorizontal: 16, paddingVertical: 12 },
  depositDetailLabel: { flex: 1, fontSize: 14, lineHeight: 20, color: 'rgba(255,255,255,0.55)' },
  depositDetailValue: { fontSize: 14, lineHeight: 20, fontWeight: '500', color: 'white', textAlign: 'right', flexShrink: 1 },
  depositDetailValueGroup: { flex: 1, alignItems: 'flex-end', gap: 3 },
  depositProgress: { alignItems: 'center', padding: 28, gap: 16 },
  depositFeeTier: { borderTopWidth: 1, borderTopColor: 'rgba(255,255,255,0.08)', paddingVertical: 8 },
  depositFeeRange: { paddingHorizontal: 16, paddingVertical: 12, color: 'white', fontSize: 14, fontWeight: '500' },
  depositExpandable: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', paddingVertical: 8 },
  depositAddressSmall: { color: 'rgba(255,255,255,0.55)', fontSize: 12, lineHeight: 20, paddingVertical: 8 },
  depositFootnote: { color: 'rgba(255,255,255,0.4)', fontSize: 12, lineHeight: 18 },
  scrollContent: {
    flexGrow: 1,
    paddingHorizontal: 16,
  },
  contentContainer: {
    flex: 1,
    alignItems: 'center',
    justifyContent: 'space-between', // This will push share button to bottom
  },
  qrSection: {
    alignItems: 'center',
    marginTop: 60,
    marginBottom: 40,
  },
  qrAndAddressContainer: {
    alignItems: 'center',
  },
  qrContainer: {
    padding: 24,
    backgroundColor: 'white',
    borderTopLeftRadius: 20,
    borderTopRightRadius: 20,
    alignItems: 'center',
    justifyContent: 'center',
  },
  qrPlaceholder: {
    width: '100%',
    height: 320,
    justifyContent: 'center',
    alignItems: 'center',
    backgroundColor: '#f0f0f0',
  },
  loadingText: {
    marginTop: 10,
  },
  errorText: {
    color: '#666',
  },
  addressContainer: {
    alignItems: 'center',
    backgroundColor: overlayBackground,
    borderBottomRightRadius: 16,
    borderBottomLeftRadius: 16,
    padding: 16,
    width: '100%',
    minHeight: 100,
    justifyContent: 'center',
  },
  addressDisplay: {
    textAlign: 'center',
    lineHeight: 24,
    color: 'white',
    fontSize: 14,
  },
  addressTextContainer: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    justifyContent: 'center',
    alignItems: 'center',
  },
  actionButtons: {
    width: '100%',
    gap: 8,
    marginBottom: 20, // Add some margin from the bottom edge
  },
  shareButton: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    backgroundColor: 'rgba(255, 255, 255, 0.15)',
    paddingVertical: 18,
    borderRadius: 16,
    gap: 12,
  },
  shareButtonText: {
    color: 'white',
    fontSize: 16,
    fontWeight: '600',
  },
  successMessage: {
    color: 'rgba(255, 255, 255, 0.8)',
    textAlign: 'center',
    marginTop: 100,
  },
  tokenSuccessContainer: {
    alignItems: 'center',
    paddingVertical: 32,
  },
  tokenSuccessIcon: {
    marginBottom: 16,
  },
  tokenSuccessTitle: {
    color: 'rgba(255, 255, 255, 0.9)',
    fontSize: 18,
    fontWeight: '600',
    textAlign: 'center',
    marginBottom: 8,
  },
  tokenSuccessSubtitle: {
    color: 'rgba(255, 255, 255, 0.8)',
    fontSize: 14,
    textAlign: 'center',
  },
});
