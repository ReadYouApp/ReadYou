package me.ash.reader.infrastructure.preference

import android.content.Context
import androidx.compose.runtime.Composable
import androidx.compose.runtime.compositionLocalOf
import androidx.compose.ui.res.stringResource
import androidx.datastore.preferences.core.Preferences
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.launch
import me.ash.reader.R
import me.ash.reader.ui.ext.DataStoreKey
import me.ash.reader.ui.ext.DataStoreKey.Companion.flowArticleListImage
import me.ash.reader.ui.ext.dataStore
import me.ash.reader.ui.ext.put

val LocalFlowArticleListImage =
    compositionLocalOf<FlowArticleListImagePreference> { FlowArticleListImagePreference.default }

sealed class FlowArticleListImagePreference(val value: Int) : Preference() {
    object NONE: FlowArticleListImagePreference(0)
    object SMALL : FlowArticleListImagePreference(1)
    object LARGE : FlowArticleListImagePreference(2)

    override fun put(context: Context, scope: CoroutineScope) {
        scope.launch {
            context.dataStore.put(
                DataStoreKey.flowArticleListImage,
                value
            )
        }
    }

    @Composable
    fun description(): String {
        return when (this) {
            NONE -> stringResource(R.string.none_image)
            SMALL -> stringResource(R.string.small_image)
            LARGE -> stringResource(R.string.large_image)
        }
    }

    companion object {

        val default = SMALL
        val values = listOf(NONE, SMALL, LARGE)

        fun fromPreferences(preferences: Preferences) =
            when (preferences[DataStoreKey.keys[flowArticleListImage]?.key as Preferences.Key<*>]) {
                0 -> NONE
                1 -> SMALL
                2 -> LARGE
                else -> default
            }
    }
}
