import React, { useState, useEffect, useRef } from 'react';
import {
  StyleSheet, Text, View, TextInput, TouchableOpacity,
  ActivityIndicator, Alert, ScrollView, Image, SafeAreaView,
  StatusBar, RefreshControl
} from 'react-native';
import { CameraView, useCameraPermissions } from 'expo-camera';
import * as Location from 'expo-location';
import AsyncStorage from '@react-native-async-storage/async-storage';

const API_URL = 'http://192.168.1.125:3000';

const time = (d) =>
  new Date(d).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });

// Отправка фото на сервер
const sendPhoto = (path, token, form) =>
  new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open('POST', API_URL + path);
    xhr.setRequestHeader('Authorization', `Bearer ${token}`);
    xhr.timeout = 30000;
    xhr.onload = () => {
      if (xhr.status === 200) return resolve();
      let message = `Ошибка сервера ${xhr.status}`;
      try { message = JSON.parse(xhr.responseText).error || message; } catch (e) {}
      reject(new Error(message));
    };
    xhr.onerror = () => reject(new Error('Нет связи с сервером'));
    xhr.ontimeout = () => reject(new Error('Сервер не отвечает'));
    xhr.send(form);
  });

export default function App() {
  const [token, setToken] = useState(null);
  const [user, setUser] = useState(null);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);

  const [isLogin, setIsLogin] = useState(true);
  const [fullName, setFullName] = useState('');
  const [phone, setPhone] = useState('');
  const [password, setPassword] = useState('');

  const [openShift, setOpenShift] = useState(null);
  const [cameraActive, setCameraActive] = useState(false);
  const [camPermission, requestCamPermission] = useCameraPermissions();
  const cameraRef = useRef(null);

  const [bossData, setBossData] = useState({ onShift: [], done: [], pending: [] });
  const [refreshing, setRefreshing] = useState(false);

  useEffect(() => {
    (async () => {
      const saved = await AsyncStorage.getItem('@token');
      if (saved) {
        setToken(saved);
        await loadMe(saved);
      }
      setLoading(false);
    })();
  }, []);

  const logout = async () => {
    await AsyncStorage.removeItem('@token');
    setToken(null);
    setUser(null);
    setOpenShift(null);
  };

  const loadBoss = async (t) => {
    try {
      const res = await fetch(`${API_URL}/api/boss/dashboard`, {
        headers: { Authorization: `Bearer ${t}` }
      });
      if (res.ok) setBossData(await res.json());
    } catch (e) {
      console.log(e);
    }
  };

  const loadMe = async (t) => {
    try {
      const res = await fetch(`${API_URL}/api/me`, {
        headers: { Authorization: `Bearer ${t}` }
      });
      if (!res.ok) return logout();
      const data = await res.json();
      setUser(data.user);
      setOpenShift(data.openShift);
      if (data.user.role === 'boss') await loadBoss(t);
    } catch (e) {
      Alert.alert('Нет связи с сервером', 'Проверьте, что сервер запущен и телефон в той же сети Wi-Fi.');
    }
  };

  const handleAuth = async () => {
    if (!phone || !password) return Alert.alert('Заполните телефон и пароль');
    if (!isLogin && !fullName.trim()) return Alert.alert('Введите фамилию и имя');
    setBusy(true);
    try {
      const res = await fetch(`${API_URL}/api/auth/${isLogin ? 'login' : 'register'}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ fullName, phone, password })
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'Ошибка');
      await AsyncStorage.setItem('@token', data.token);
      setToken(data.token);
      await loadMe(data.token);
    } catch (e) {
      Alert.alert('Ошибка', e.message);
    } finally {
      setBusy(false);
    }
  };

  const openCamera = async () => {
    if (!camPermission?.granted) {
      const cam = await requestCamPermission();
      if (!cam.granted) return Alert.alert('Разрешите доступ к камере в настройках');
    }
    const loc = await Location.requestForegroundPermissionsAsync();
    if (!loc.granted) return Alert.alert('Разрешите доступ к геопозиции в настройках');
    setCameraActive(true);
  };

  const takePhoto = async () => {
    if (!cameraRef.current || busy) return;
    setBusy(true);
    try {
      const photo = await cameraRef.current.takePictureAsync({ quality: 0.4 });
      const pos = await Location.getCurrentPositionAsync({ accuracy: Location.Accuracy.High });

      const form = new FormData();
      form.append('photo', { uri: photo.uri, name: 'shift.jpg', type: 'image/jpeg' });
      form.append('lat', String(pos.coords.latitude));
      form.append('lon', String(pos.coords.longitude));

      await sendPhoto(openShift ? '/api/shifts/end' : '/api/shifts/start', token, form);

      setCameraActive(false);
      Alert.alert(openShift ? '🔴 Смена завершена!' : '🟢 Смена открыта!');
      await loadMe(token);
    } catch (e) {
      Alert.alert('Ошибка', e.message);
    } finally {
      setBusy(false);
    }
  };

  const approve = async (id) => {
    try {
      await fetch(`${API_URL}/api/boss/workers/${id}/approve`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}` }
      });
      await loadBoss(token);
    } catch (e) {
      Alert.alert('Ошибка', e.message);
    }
  };

  const refresh = async () => {
    setRefreshing(true);
    await loadBoss(token);
    setRefreshing(false);
  };

  if (loading) {
    return (
      <View style={styles.center}>
        <ActivityIndicator size="large" color="#22d3ee" />
      </View>
    );
  }

  // КАМЕРА: сверху видео, кнопки под ним
  if (cameraActive) {
    return (
      <View style={styles.camScreen}>
        <CameraView style={styles.camera} facing="front" ref={cameraRef} />
        <View style={styles.camPanel}>
          <TouchableOpacity style={styles.camSide} onPress={() => setCameraActive(false)} disabled={busy}>
            <Text style={styles.camCancel}>Отмена</Text>
          </TouchableOpacity>
          <TouchableOpacity style={styles.shutter} onPress={takePhoto} disabled={busy}>
            {busy ? <ActivityIndicator color="#22d3ee" /> : <View style={styles.shutterInner} />}
          </TouchableOpacity>
          <View style={styles.camSide} />
        </View>
      </View>
    );
  }

  // ВХОД
  if (!token || !user) {
    return (
      <SafeAreaView style={styles.container}>
        <StatusBar barStyle="light-content" />
        <ScrollView contentContainerStyle={styles.authBox} keyboardShouldPersistTaps="handled">
          <Text style={styles.logo}>📋 СМЕНА</Text>
          <Text style={styles.subLogo}>{isLogin ? 'Вход в систему' : 'Регистрация сотрудника'}</Text>
          {!isLogin && (
            <TextInput style={styles.input} placeholder="Фамилия и Имя" placeholderTextColor="#64748b"
              value={fullName} onChangeText={setFullName} />
          )}
          <TextInput style={styles.input} placeholder="Номер телефона" placeholderTextColor="#64748b"
            keyboardType="phone-pad" value={phone} onChangeText={setPhone} />
          <TextInput style={styles.input} placeholder="Пароль (от 6 символов)" placeholderTextColor="#64748b"
            secureTextEntry value={password} onChangeText={setPassword} />
          <TouchableOpacity style={styles.btnPrimary} onPress={handleAuth} disabled={busy}>
            {busy ? <ActivityIndicator color="#fff" /> : (
              <Text style={styles.btnText}>{isLogin ? 'Войти' : 'Зарегистрироваться'}</Text>
            )}
          </TouchableOpacity>
          <TouchableOpacity onPress={() => setIsLogin(!isLogin)} style={{ marginTop: 20 }}>
            <Text style={styles.linkText}>
              {isLogin ? 'Первый раз? Зарегистрироваться' : 'Уже есть аккаунт? Войти'}
            </Text>
          </TouchableOpacity>
        </ScrollView>
      </SafeAreaView>
    );
  }

  // ОЖИДАНИЕ ОДОБРЕНИЯ
  if (!user.approved) {
    return (
      <View style={styles.center}>
        <Text style={styles.title}>⏳ Заявка на рассмотрении</Text>
        <TouchableOpacity style={styles.btnPrimary} onPress={() => loadMe(token)}>
          <Text style={styles.btnText}>Проверить статус</Text>
        </TouchableOpacity>
        <TouchableOpacity onPress={logout} style={{ marginTop: 20 }}>
          <Text style={styles.linkText}>Выйти</Text>
        </TouchableOpacity>
      </View>
    );
  }

  const header = (role) => (
    <View style={styles.header}>
      <View>
        <Text style={styles.greeting}>{role}</Text>
        <Text style={styles.headerName}>{user.fullName}</Text>
      </View>
      <TouchableOpacity onPress={logout} style={styles.logoutBtn}>
        <Text style={styles.logoutText}>Выход</Text>
      </TouchableOpacity>
    </View>
  );

  // КАБИНЕТ РУКОВОДИТЕЛЯ
  if (user.role === 'boss') {
    return (
      <SafeAreaView style={styles.container}>
        <StatusBar barStyle="light-content" />
        {header('👑 Руководитель')}
        <ScrollView
          contentContainerStyle={{ padding: 16 }}
          refreshControl={<RefreshControl refreshing={refreshing} onRefresh={refresh} tintColor="#22d3ee" />}
        >
          {bossData.pending.length > 0 && (
            <View style={styles.section}>
              <Text style={[styles.sectionTitle, { color: '#f59e0b' }]}>⚠️ Заявки ({bossData.pending.length})</Text>
              {bossData.pending.map((p) => (
                <View key={p.id} style={styles.card}>
                  <Text style={styles.cardName}>{p.full_name}</Text>
                  <Text style={styles.cardSub}>Тел: {p.phone}</Text>
                  <TouchableOpacity style={styles.btnApprove} onPress={() => approve(p.id)}>
                    <Text style={styles.btnText}>Одобрить доступ</Text>
                  </TouchableOpacity>
                </View>
              ))}
            </View>
          )}

          <View style={styles.section}>
            <Text style={[styles.sectionTitle, { color: '#22c55e' }]}>🟢 Сейчас на смене ({bossData.onShift.length})</Text>
            {bossData.onShift.length === 0 && <Text style={styles.cardSub}>Никого нет</Text>}
            {bossData.onShift.map((s) => (
              <View key={s.id} style={[styles.card, styles.row]}>
                <Image source={{ uri: API_URL + s.start_photo }} style={styles.avatar} />
                <View style={{ flex: 1 }}>
                  <Text style={styles.cardName}>{s.full_name}</Text>
                  <Text style={styles.cardSub}>Пришёл: {time(s.start_time)}</Text>
                  <Text style={styles.cardSub}>📍 {s.start_place}</Text>
                  {s.is_late && <Text style={{ color: '#f59e0b' }}>⏰ Опоздал</Text>}
                </View>
              </View>
            ))}
          </View>

          <View style={styles.section}>
            <Text style={[styles.sectionTitle, { color: '#94a3b8' }]}>🏁 Завершили смену ({bossData.done.length})</Text>
            {bossData.done.map((s) => (
              <View key={s.id} style={styles.card}>
                <Text style={styles.cardName}>{s.full_name}</Text>
                <Text style={styles.cardSub}>{time(s.start_time)} – {time(s.end_time)}</Text>
              </View>
            ))}
          </View>
        </ScrollView>
      </SafeAreaView>
    );
  }

  // ЭКРАН РАБОЧЕГО
  return (
    <SafeAreaView style={styles.container}>
      <StatusBar barStyle="light-content" />
      {header('👷 Сотрудник')}
      <View style={styles.workerBody}>
        <View style={styles.statusCard}>
          <Text style={[styles.statusValue, { color: openShift ? '#22c55e' : '#f87171' }]}>
            {openShift ? '🟢 ВЫ НА СМЕНЕ' : '🔴 НЕ НА СМЕНЕ'}
          </Text>
          {openShift && <Text style={styles.cardSub}>Начало: {time(openShift.start_time)}</Text>}
        </View>
        <TouchableOpacity
          style={[styles.actionBtn, { backgroundColor: openShift ? '#ef4444' : '#22c55e' }]}
          onPress={openCamera}
        >
          <Text style={styles.actionBtnText}>{openShift ? '🚪 ЗАКОНЧИТЬ СМЕНУ' : '📸 НАЧАТЬ СМЕНУ'}</Text>
        </TouchableOpacity>
      </View>
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1, backgroundColor: '#0f172a' },
  center: { flex: 1, justifyContent: 'center', alignItems: 'center', backgroundColor: '#0f172a', padding: 24 },
  authBox: { flexGrow: 1, justifyContent: 'center', padding: 24 },
  logo: { fontSize: 32, fontWeight: '900', color: '#22d3ee', textAlign: 'center', marginBottom: 8 },
  subLogo: { fontSize: 16, color: '#94a3b8', textAlign: 'center', marginBottom: 32 },
  input: { backgroundColor: '#1e293b', color: '#fff', padding: 16, borderRadius: 12, marginBottom: 14, fontSize: 16 },
  btnPrimary: { backgroundColor: '#0284c7', padding: 16, borderRadius: 12, alignItems: 'center', alignSelf: 'stretch' },
  btnText: { color: '#fff', fontSize: 16, fontWeight: '700' },
  linkText: { color: '#22d3ee', textAlign: 'center', fontSize: 14 },
  title: { fontSize: 20, fontWeight: '700', color: '#fff', marginBottom: 24 },
  header: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', padding: 16 },
  greeting: { color: '#94a3b8', fontSize: 14 },
  headerName: { color: '#fff', fontSize: 18, fontWeight: '700' },
  logoutBtn: { backgroundColor: '#334155', paddingVertical: 8, paddingHorizontal: 12, borderRadius: 8 },
  logoutText: { color: '#cbd5e1', fontSize: 13 },
  section: { marginBottom: 24 },
  sectionTitle: { fontSize: 18, fontWeight: '700', marginBottom: 12 },
  card: { backgroundColor: '#1e293b', padding: 16, borderRadius: 12, marginBottom: 10 },
  row: { flexDirection: 'row', alignItems: 'center', gap: 12 },
  cardName: { color: '#fff', fontSize: 16, fontWeight: '700' },
  cardSub: { color: '#94a3b8', fontSize: 13, marginTop: 4 },
  avatar: { width: 60, height: 60, borderRadius: 30, backgroundColor: '#334155' },
  btnApprove: { backgroundColor: '#22c55e', padding: 10, borderRadius: 8, marginTop: 10, alignItems: 'center' },
  workerBody: { flex: 1, justifyContent: 'center', padding: 20 },
  statusCard: { backgroundColor: '#1e293b', padding: 24, borderRadius: 16, alignItems: 'center', marginBottom: 30 },
  statusValue: { fontSize: 24, fontWeight: '900' },
  actionBtn: { padding: 24, borderRadius: 16, alignItems: 'center' },
  actionBtnText: { color: '#fff', fontSize: 20, fontWeight: '900' },
  camScreen: { flex: 1, backgroundColor: '#000' },
  camera: { flex: 1 },
  camPanel: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', paddingHorizontal: 20, paddingTop: 20, paddingBottom: 45 },
  camSide: { width: 80 },
  camCancel: { color: '#fff', fontSize: 17 },
  shutter: { width: 80, height: 80, borderRadius: 40, borderWidth: 5, borderColor: '#22d3ee', justifyContent: 'center', alignItems: 'center' },
  shutterInner: { width: 60, height: 60, borderRadius: 30, backgroundColor: '#fff' }
});
