import { Ionicons } from '@expo/vector-icons';
import React, { useRef, useState } from 'react';
import { FlatList, NativeScrollEvent, NativeSyntheticEvent, StyleSheet, TextInput, View } from 'react-native';
import Pressable from '../Pressable';
import { ThemedText } from '../ThemedText';
import AssetListItem from './AssetListItem';
import { AssetId } from '@shared/types/asset';

export interface AssetPickerItem {
  id: string;
  asset?: AssetId;
  name: string;
  networkDisplayName: string;
  logo?: string;
  searchText?: string;
}

/** Search/list presentation extracted from transfer/select-asset. Callers own eligibility and selection. */
export default function AssetPicker({
  items,
  onSelect,
  onScroll,
  bottomInset = 0,
  disabled = false,
  wrapList = (list) => list,
}: {
  items: AssetPickerItem[];
  onSelect: (id: string) => void;
  onScroll?: (event: NativeSyntheticEvent<NativeScrollEvent>) => void;
  bottomInset?: number;
  disabled?: boolean;
  wrapList?: (list: React.ReactElement) => React.ReactNode;
}) {
  const [searchText, setSearchText] = useState('');
  const searchInputRef = useRef<TextInput>(null);
  const query = searchText.trim().toLowerCase();
  const filtered = items.filter((item) => `${item.name} ${item.networkDisplayName} ${item.searchText || ''}`.toLowerCase().includes(query));
  return (
    <View style={{ flex: 1 }}>
      <Pressable style={styles.searchContainer} onPress={() => searchInputRef.current?.focus()} activeOpacity={1}>
        <Ionicons name="search" size={18} color="rgba(255, 255, 255, 0.4)" style={styles.searchIcon} />
        <TextInput
          ref={searchInputRef}
          style={styles.searchInput}
          placeholder="Search"
          placeholderTextColor="rgba(255, 255, 255, 0.4)"
          value={searchText}
          onChangeText={setSearchText}
          autoCapitalize="none"
          autoCorrect={false}
          returnKeyType="search"
          clearButtonMode="while-editing"
          testID="SelectAssetSearch"
        />
      </Pressable>
      {wrapList(
        <FlatList
          data={filtered}
          keyExtractor={(item) => item.id}
          renderItem={({ item, index }) => (
            <AssetListItem
              asset={item.asset}
              display={item}
              disabled={disabled}
              onPress={() => onSelect(item.id)}
              isFirst={index === 0}
              isLast={index === filtered.length - 1}
              testID={`TransferAsset-${item.id}`}
            />
          )}
          contentContainerStyle={[styles.listContent, { paddingBottom: 40 + bottomInset }]}
          ItemSeparatorComponent={() => <View style={styles.separator} />}
          showsVerticalScrollIndicator={false}
          keyboardShouldPersistTaps="handled"
          keyboardDismissMode="on-drag"
          onScroll={onScroll}
          scrollEventThrottle={16}
          ListEmptyComponent={
            <View style={styles.emptyState}>
              <ThemedText style={styles.emptyText}>No assets found. Try another search.</ThemedText>
            </View>
          }
        />
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  searchContainer: {
    flexDirection: 'row',
    alignItems: 'center',
    backgroundColor: 'rgba(255, 255, 255, 0.08)',
    borderRadius: 12,
    paddingHorizontal: 12,
    marginBottom: 16,
    height: 44,
  },
  searchIcon: {
    marginRight: 8,
  },
  searchInput: {
    flex: 1,
    fontSize: 16,
    color: 'rgba(255, 255, 255, 0.8)',
    padding: 0,
    margin: 0,
  },
  listContent: {
    gap: 2,
  },
  separator: {
    height: 2,
  },
  emptyState: {
    flex: 1,
    justifyContent: 'center',
    alignItems: 'center',
    paddingHorizontal: 40,
  },
  emptyText: {
    fontSize: 16,
    color: 'rgba(255, 255, 255, 0.6)',
    textAlign: 'center',
    lineHeight: 24,
  },
});
