import React from 'react';
import { Stack } from 'expo-router';
import { ImportContacts, useImportLabels } from '../../../features/contacts/ImportContacts';

export default function ImportContactsScreen() {
  const { title } = useImportLabels();
  return (
    <>
      <Stack.Screen options={{ title }} />
      <ImportContacts />
    </>
  );
}
