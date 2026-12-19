import React, { useState } from 'react';
import { Button, Text, TextInput, View } from 'react-native';
import { fetchICalFeed } from '../mobile/src/features/iCal_feed';

export default function ICalFeedRoute() {
  const [connectionId, setConnectionId] = useState('');
  const [status, setStatus] = useState('');

  async function loadFeed() {
    setStatus('Loading...');
    try {
      const baseUrl =
        (typeof process !== 'undefined' && process.env?.EXPO_PUBLIC_API_BASE_URL) ||
        'http://localhost:3000';
      const feed = await fetchICalFeed(baseUrl, connectionId);
      setStatus(`Loaded ${feed.events.length} events (cache: ${feed.cacheStatus})`);
    } catch (error) {
      setStatus(error instanceof Error ? error.message : 'Unable to load iCal feed');
    }
  }

  return (
    <View style={{ flex: 1, gap: 12, padding: 16 }}>
      <Text>SubTrackr iCal feed</Text>
      <TextInput
        value={connectionId}
        onChangeText={setConnectionId}
        placeholder="Calendar connection ID"
        autoCapitalize="none"
      />
      <Button title="Load feed" onPress={loadFeed} />
      {status ? <Text>{status}</Text> : null}
    </View>
  );
}
